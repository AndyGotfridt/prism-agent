import { ApiError } from '../api.js';
import { writePrinterLog } from '../printer-log.js';
import { httpRequest } from './plugs.js';
import { discoverPrinters } from './drivers/discover.js';
import { probeDriver } from './drivers/probe.js';
import { octoprintAppKey } from './drivers/octoprint-appkey.js';
import { createWriteStream, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { cleanRemote } from './ftps.js';
import { log, warn } from '../log.js';

/**
 * Comandos del server a las impresoras del puente (docs/PLAN-AGENT-BRIDGE.md §5, fases 2-5: MQTT, cámara, archivos por FTPS y enchufes). Los retira de
 * `GET /bridge/commands` y los ejecuta contra la conexión MQTT que el puente ya tiene abierta; devuelve el
 * resultado por `POST /bridge/commands/{id}/result`.
 *
 * Quién avisa: el timbre (`Realtime`) llama a `poke()` y se consulta al instante. Con el timbre conectado
 * igual se sondea cada 15 s (red de seguridad); sin él, cada 2 s.
 *
 * Qué NO hace: no decide nada ni arma tópicos. Una lista cerrada de tipos, sólo contra impresoras de su
 * config, sólo en `device/{serial}/request` (lo fija `MqttLink`). El vencimiento lo hace el server: un comando
 * vencido nunca se entrega, así que no depende del reloj de esta máquina.
 */
const POLL_WITH_BELL_MS = 15_000;
const POLL_WITHOUT_BELL_MS = 2_000;
const MAX_IN_FLIGHT = 8;
const MAX_PAYLOAD_BYTES = 256 * 1024;
/** Raíces del JSON que la impresora entiende; cualquier otra cosa se rechaza. */
const ALLOWED_ROOTS = new Set(['print', 'pushing', 'system', 'info', 'camera', 'xcam', 'upgrade']);
const FIRMWARE_HOSTS = new Set(['public-cdn.bblmw.com', 'upgrade-file.bambulab.com']);

/** @param {unknown} payload */
export function validatePayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'El comando no es un objeto';
    const keys = Object.keys(payload);
    if (keys.length === 0 || keys.some((k) => !ALLOWED_ROOTS.has(k))) return 'El comando tiene una sección que el puente no acepta';
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES) return 'El comando es demasiado grande';
    if ('upgrade' in payload) return validateUpgrade(payload);

    return null;
}

/**
 * `upgrade` es la raíz con la que Bambu Studio manda a instalar un firmware. Acá sólo se deja pasar `start` del módulo `ota`, solo en el
 * comando (sin otras raíces) y con un `.zip` de la descarga oficial de Bambu o un `.zip` que ya está en la tarjeta SD (`ftp:///nombre.zip`).
 *
 * @param {Record<string, any>} payload
 */
function validateUpgrade(payload) {
    const u = payload.upgrade;
    if (Object.keys(payload).length !== 1 || !u || typeof u !== 'object') return 'El comando de actualización no es válido';
    if (u.command !== 'start' || u.module !== 'ota') return 'Sólo se acepta iniciar la actualización del firmware (ota)';
    if (!/^\d{2}(\.\d{2}){3}$/.test(String(u.version ?? ''))) return 'La versión del firmware no es válida';

    const url = String(u.url ?? '');
    if (/^ftp:\/\/\/[A-Za-z0-9._-]+\.zip$/.test(url)) return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:' && FIRMWARE_HOSTS.has(parsed.hostname) && /^\/upgrade\/device\/[A-Za-z0-9._/-]+\.zip$/.test(parsed.pathname)) return null;
    } catch {
        // cae al rechazo de abajo
    }

    return 'El firmware tiene que ser de la descarga oficial de Bambu o un .zip de la tarjeta SD';
}

export class CommandRunner {
    /**
     * @param {{ getApi: () => import('../api.js').Api | null, getLink: (printerId: number) => import('./mqtt-link.js').MqttLink | undefined, camera: import('./camera.js').CameraService, ftp: import('./ftps.js').FtpService, bellUp: () => boolean, onForbidden: () => void }} hooks
     */
    constructor({ getApi, getLink, camera, ftp, bellUp, onForbidden }) {
        this.getApi = getApi;
        this.getLink = getLink;
        this.camera = camera;
        this.ftp = ftp;
        this.bellUp = bellUp;
        this.onForbidden = onForbidden;
        this.running = false;
        this.timer = null;
        this.polling = false;
        this.again = false;
        this.inFlight = 0;
        this.seen = new Set(); // ids ya ejecutados (defensa contra una entrega repetida)
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.schedule(0);
    }

    stop() {
        this.running = false;
        clearTimeout(this.timer);
        this.timer = null;
    }

    /** Sonó el timbre (o se reconectó): consultar ya. */
    poke() {
        if (!this.running) return;
        if (this.polling) {
            this.again = true;

            return;
        }
        clearTimeout(this.timer);
        this.schedule(0);
    }

    schedule(ms) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.poll(), ms);
        this.timer.unref?.();
    }

    async poll() {
        if (!this.running || this.polling) return;
        this.polling = true;
        try {
            const api = this.getApi();
            if (api && this.inFlight < MAX_IN_FLIGHT) {
                const { data } = await api.get('/bridge/commands');
                for (const cmd of data?.commands ?? []) this.run(cmd);
            }
        } catch (err) {
            if (err instanceof ApiError && err.status === 403) this.onForbidden();
            else if (!(err instanceof ApiError && err.retryable)) warn(`Puente: no se pudo leer la cola de comandos: ${err.message}`);
        } finally {
            this.polling = false;
            if (this.running) {
                const again = this.again;
                this.again = false;
                this.schedule(again ? 0 : this.bellUp() ? POLL_WITH_BELL_MS : POLL_WITHOUT_BELL_MS);
            }
        }
    }

    /** Ejecuta sin esperar (puede tardar hasta el timeout del ack) y siempre informa el resultado. */
    run(cmd) {
        if (this.seen.has(cmd.id)) return;
        // Vencimiento relativo al momento en que llegó (no depende del reloj de esta computadora).
        cmd.deadline = Date.now() + (Number(cmd.ttl) || 30) * 1000;
        this.seen.add(cmd.id);
        if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);

        this.inFlight++;
        this.execute(cmd)
            .then((result) => this.report(cmd, { ok: true, result }))
            .catch((err) => {
                warn(`Puente: el comando ${cmd.type} (#${cmd.id}) falló: ${err.message}`);
                writePrinterLog(cmd.printer_id, 'WARN', `Comando ${cmd.type} (#${cmd.id}) falló: ${err.message}`);

                return this.report(cmd, { ok: false, error: String(err.message ?? err).slice(0, 500) });
            })
            .finally(() => {
                this.inFlight--;
                // Liberó un lugar: si había cola, seguir sin esperar al próximo sondeo.
                if (this.running) this.poke();
            });
    }

    /** @returns {Promise<object>} lo que va en `result` */
    async execute(cmd) {
        // Enchufes: no son de una impresora; los guarda la restricción a IPs privadas (plugs.js).
        if (cmd.type === 'http.request' || cmd.type === 'http.poll') return httpRequest(cmd.payload ?? {});
        // Probar la conexión con una impresora de otra marca antes de guardarla (BETA): no es de una impresora del puente todavía.
        if (cmd.type === 'driver.probe') return probeDriver(cmd.payload ?? {});
        if (cmd.type === 'driver.discover') return discoverPrinters();
        if (cmd.type === 'driver.appkey') return octoprintAppKey(cmd.payload ?? {});
        // Chequeo de vida del server: con contestar alcanza.
        if (cmd.type === 'bridge.ping') return {};

        const link = this.getLink(cmd.printer_id);
        if (!link) throw new Error('Esa impresora no es de este puente');

        // Mandar a imprimir en una impresora de otra marca (BETA): baja el archivo del server y lo sube a la impresora.
        if (cmd.type === 'driver.upload') return this.driverUpload(cmd, link);

        // Pausar, reanudar o cancelar en una impresora de otra marca (BETA): lo hace su driver, y sólo si sabe.
        if (cmd.type === 'driver.control') {
            const action = String(cmd.payload?.action ?? '');
            if (!['pause', 'resume', 'stop'].includes(action)) throw new Error('Acción no válida');
            if (typeof link.driver?.control !== 'function') throw new Error('Esta impresora no se puede controlar desde HexPrint todavía');
            await link.driver.control(action);

            return {};
        }

        // Escribir el material de una ranura (CFS de Creality): lo hace su driver, y sólo si sabe.
        if (cmd.type === 'driver.slot') {
            if (typeof link.driver?.setSlot !== 'function') throw new Error('Esta impresora no deja cambiar el filamento desde HexPrint');
            const p = cmd.payload ?? {};
            const slot = Number(p.slot);
            if (!Number.isInteger(slot) || slot < 0 || slot > 63) throw new Error('Ranura no válida');
            await link.driver.setSlot(slot, {
                type: String(p.type ?? '').slice(0, 30),
                vendor: String(p.vendor ?? '').slice(0, 40),
                name: String(p.name ?? '').slice(0, 60),
                color: /^#?[0-9a-fA-F]{6}$/.test(String(p.color ?? '')) ? String(p.color).replace('#', '').toLowerCase() : null,
                minTemp: Number(p.min_temp) || 0,
                maxTemp: Number(p.max_temp) || 0,
            });

            return {};
        }

        // Lo de abajo (MQTT y archivos por FTPS) es sólo de Bambu: una impresora de otra marca no lo entiende.
        if (link.driver !== undefined && !cmd.type.startsWith('camera.')) throw new Error('Esa orden no existe para esta impresora todavía');

        switch (cmd.type) {
            case 'camera.watch':
                if (!link.printer.camera) throw new Error('Esa impresora no tiene cámara soportada');
                // La cámara de otra marca (foto por HTTP o WebRTC) no depende de la lectura de estado, que al arrancar todavía no corrió.
                if (link.driver === undefined && !link.connected) throw new Error('La impresora no está conectada al puente (apagada o fuera de la red)');
                this.camera.watch(link.printer, Number(cmd.payload?.seconds) || 60);

                return {};
            case 'camera.snapshot':
                if (!link.printer.camera) throw new Error('Esa impresora no tiene cámara soportada');

                return this.camera.snapshot(link.printer, cmd.id);
            case 'ftp.size':
            case 'ftp.list':
            case 'ftp.head':
            case 'ftp.delete':
            case 'ftp.put':
            case 'ftp.get':
                return this.ftp.run(link.printer, cmd);
            case 'mqtt.publish':
            case 'mqtt.request':
                return this.executeMqtt(cmd, link);
            default:
                throw new Error(`El puente no conoce el comando «${cmd.type}»`);
        }
    }

    /**
     * `driver.upload`: el archivo viaja server → agente (token de un solo uso, como en `ftp.put`) y agente → impresora por HTTP (el driver). Sólo se
     * sube G-code; el avance se informa en las dos etapas (`download` y `upload`).
     */
    async driverUpload(cmd, link) {
        if (typeof link.driver?.upload !== 'function') throw new Error('Esta impresora no recibe archivos desde HexPrint todavía');
        const api = this.getApi();
        if (!api) throw new Error('Sin conexión con el server');
        const token = String(cmd.payload?.token ?? '');
        if (!/^[A-Za-z0-9]{20,100}$/.test(token)) throw new Error('Token de archivo inválido');
        const name = cleanRemote(cmd.payload?.remote, { flat: true });
        if (!/\.(gcode|gco|g)$/i.test(name)) throw new Error('Sólo se pueden mandar archivos G-code a esta impresora');
        const start = cmd.payload?.start !== false;

        const progress = (phase) => async (done, total, force = false) => {
            try {
                await api.post(`/bridge/commands/${cmd.id}/progress`, { done: Math.max(0, Math.floor(done)), total: Math.max(0, Math.floor(total)), phase });
            } catch {
                // el avance es informativo: si no llega, el envío sigue
            }
        };
        const tmp = join(tmpdir(), `prisma-bridge-driverput-${cmd.id}.part`);
        try {
            const res = await api.request('GET', `/bridge/files/${token}`, { raw: true });
            if (!res.ok || !res.body) throw new Error(`El server no entregó el archivo (HTTP ${res.status})`);
            const declared = Number(cmd.payload?.size) || Number(res.headers.get('content-length')) || 0;
            const down = progress('download');
            await down(0, declared, true);
            let got = 0;
            const counter = new Transform({ transform(chunk, _e, cb) { got += chunk.length; cb(null, chunk); } });
            const ticker = setInterval(() => down(got, declared), 1_000);
            try {
                await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(tmp));
            } finally {
                clearInterval(ticker);
            }
            const size = statSync(tmp).size;
            if (declared && size !== declared) throw new Error(`Se bajaron ${size} bytes del server y se esperaban ${declared}`);
            await down(size, size, true);

            log(`Puente: mandando «${name}» a «${link.printer.name}» (${Math.round(size / 1024 / 1024)} MB${start ? ', y empieza a imprimir' : ''})`);
            const up = progress('upload');
            await up(0, size, true);
            await link.driver.upload(tmp, name, start);
            await up(size, size, true);

            return { bytes: size, started: start };
        } finally {
            rmSync(tmp, { force: true });
        }
    }

    async executeMqtt(cmd, link) {
        const bad = validatePayload(cmd.payload?.payload);
        if (bad) throw new Error(bad);

        // Diagnóstico temporal (1.1.23): qué pide el server y en qué estado está el MQTT en ese momento.
        const inner = cmd.payload.payload ?? {};
        const kind = Object.keys(inner)[0] ?? '—';
        const what = `${kind}.${inner[kind]?.command ?? '—'}`;
        link.dbg(`${cmd.type} #${cmd.id} ${what}: connected=${link.connected}, client.connected=${link.client?.connected}, sin reportes hace ${link.silentFor()} s, error=${link.error ?? '—'}`);

        switch (cmd.type) {
            case 'mqtt.publish':
                await link.publish(cmd.payload.payload).then(
                    () => link.dbg(`#${cmd.id} ${what}: publicado en el broker`),
                    (err) => {
                        link.dbg(`#${cmd.id} ${what}: FALLÓ al publicar: ${err.message}`);
                        throw err;
                    },
                );

                return {};
            case 'mqtt.request': {
                const { ack_command: ack, sequence_id: seq } = cmd.payload;
                if (typeof ack !== 'string' || ack === '' || ack.length > 60) throw new Error('Falta el comando a esperar');
                const timeout = Math.min(30, Math.max(1, Number(cmd.payload.timeout) || 10));
                const print = await link.request(cmd.payload.payload, ack, String(seq ?? ''), timeout * 1000).catch((err) => {
                    link.dbg(`#${cmd.id} ${what}: FALLÓ: ${err.message}`);
                    throw err;
                });
                link.dbg(`#${cmd.id} ${what}: ${print ? `respondió (command=${print.command}, result=${print.result ?? '—'}, reason=${print.reason ?? '—'})` : `SIN respuesta en ${timeout} s (la impresora no contestó)`}`);

                return { print };
            }
            default:
                throw new Error(`El puente no conoce el comando «${cmd.type}»`);
        }
    }

    /** El resultado es idempotente en el server: reintentar es seguro. */
    async report(cmd, body) {
        for (let attempt = 1; attempt <= 4; attempt++) {
            const api = this.getApi();
            if (!api) return;
            try {
                await api.post(`/bridge/commands/${cmd.id}/result`, body);
                if (body.ok) {
                    log(`Puente: ${cmd.type} #${cmd.id} hecho${cmd.payload?.origin ? ` (${cmd.payload.origin})` : ''}`);
                    writePrinterLog(cmd.printer_id, 'INFO', `Comando ${cmd.type} (#${cmd.id}) hecho`);
                }

                return;
            } catch (err) {
                const retry = err instanceof ApiError && err.retryable;
                if (!retry || attempt === 4) return warn(`Puente: no se pudo informar el resultado de #${cmd.id}: ${err.message}`);
                await new Promise((r) => setTimeout(r, 1000 * attempt));
            }
        }
    }
}
