import { DriverError, getJpeg, num, round1, uploadFile } from './http.js';
import { WebRtcCamera } from './webrtc-camera.js';

/**
 * Creality (K1, K2, Ender 3 V3, Hi y las de CFS). El protocolo sale del panel web del propio laminador (Creality Print, resources/web/deviceMgr):
 * un websocket local `ws://<ip>:9999` con mensajes JSON `{"method":"get"|"set","params":{...}}`. La impresora EMPUJA su estado sola (temperaturas,
 * progreso, estado...) y la CFS sale con `get boxsInfo`. Qué está confirmado y qué no (todo sale de leer código, ningún equipo real todavía):
 * - Confirmado en el código del laminador: el puerto 9999, `get boxsInfo`, `set pause` (1 pausa, 0 reanuda), `set stop`, `set opGcodeFile "printprt:<ruta>"`,
 *   la subida `POST http://<ip>/upload/<nombre>` (multipart, campo `file`), los nombres `nozzleTemp`, `bedTemp0`, `printProgress`, `printFileName`,
 *   `layer`, `TotalLayer`, `printJobTime`, `printLeftTime`, `state` (0 reposo, 1 imprime, 2 terminó, 3 falló, 4 cancelada, 5 o 6 en pausa) y
 *   `boxsInfo.materialBoxs[].materials[]` (id, color `#0RRGGBB`, type, vendor, percent, selected, state).
 * - SIN CONFIRMAR: la ruta de un archivo recién subido (se usa la de Klipper, /usr/data/printer_data/gcodes/), las claves de temperatura objetivo
 *   (`targetNozzleTemp`, `targetBedTemp0`) y si el modo seguro (wss) de las más nuevas pide otro puerto (`wss_port` en las opciones).
 */
const STATES = { 0: 'idle', 1: 'printing', 2: 'finished', 3: 'failed', 4: 'failed', 5: 'paused', 6: 'paused' };
const GCODE_DIR = '/usr/data/printer_data/gcodes/';

export class CrealityDriver {
    constructor(printer) {
        this.printer = printer;
        const [host, port] = String(printer.lan_ip).split(':');
        this.host = host;
        this.wsPort = Number(port) || Number(printer.options?.wss_port) || 9999;
        this.uploadPort = Number(printer.options?.upload_port) || 80;
        this.ws = null;
        this.data = {};
        this.boxs = null;
        this.lastMessageAt = 0;
        this.connecting = null;
    }

    /** Abre el websocket si hace falta y espera a que abra (o falla con un texto para mostrar). */
    connect() {
        if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
        if (this.connecting) return this.connecting;
        this.connecting = new Promise((resolve, reject) => {
            let ws;
            try {
                ws = new WebSocket(`ws://${this.host}:${this.wsPort}`);
            } catch {
                this.connecting = null;
                return reject(new DriverError('La dirección de la impresora no es válida'));
            }
            const timer = setTimeout(() => {
                try { ws.close(); } catch { /* ya cerrado */ }
                this.connecting = null;
                reject(new DriverError('La impresora no contestó a tiempo (revisá la IP y que esté prendida)'));
            }, 6_000);
            ws.onopen = () => {
                clearTimeout(timer);
                this.ws = ws;
                this.connecting = null;
                this.send({ method: 'get', params: { boxsInfo: 1 } });
                resolve();
            };
            ws.onmessage = (ev) => this.onMessage(ev.data);
            ws.onclose = () => {
                if (this.ws === ws) this.ws = null;
            };
            ws.onerror = () => {
                clearTimeout(timer);
                if (this.connecting) {
                    this.connecting = null;
                    reject(new DriverError('No se pudo conectar con la impresora (revisá la IP, que esté prendida y que sea una Creality)'));
                }
            };
        });

        return this.connecting;
    }

    send(msg) {
        if (this.ws?.readyState !== WebSocket.OPEN) throw new DriverError('Se perdió la conexión con la impresora');
        this.ws.send(JSON.stringify(msg));
    }

    onMessage(raw) {
        let msg;
        try {
            msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
        } catch {
            return; // la impresora también manda latidos que no son JSON
        }
        if (!msg || typeof msg !== 'object') return;
        this.lastMessageAt = Date.now();
        if (msg.boxsInfo?.materialBoxs) this.boxs = msg.boxsInfo;
        Object.assign(this.data, msg);
    }

    /** Espera a que llegue el primer estado de la impresora (las que no contestan sólo tienen el puerto abierto). */
    async firstState() {
        const until = Date.now() + 5_000;
        while (!this.lastMessageAt && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
        if (!this.lastMessageAt) throw new DriverError('La impresora abrió la conexión pero no informó su estado: ¿es una Creality con el puerto 9999?');
    }

    async probe() {
        await this.connect();
        await this.firstState();
        const model = this.data.model ?? this.data.hostname ?? '';

        return { ok: true, info: `Creality${model ? ` ${model}` : ''} (${STATES[this.data.state] ?? 'sin estado'})` };
    }

    /** Pausar, reanudar o cancelar: `set pause 1|0` y `set stop 1` (los usa el propio laminador). */
    async control(action) {
        await this.connect();
        const params = { pause: { pause: 1 }, resume: { pause: 0 }, stop: { stop: 1 } }[action];
        if (!params) throw new DriverError('Esta impresora no sabe hacer eso desde HexPrint');
        this.send({ method: 'set', params });
    }

    /**
     * Sube un G-code (`POST http://<ip>/upload/<nombre>`, multipart con `file`, como el laminador) y, si `start`, pide imprimirlo con
     * `set opGcodeFile "printprt:<ruta>"`. La ruta del archivo recién subido es SIN CONFIRMAR (se usa la de Klipper).
     */
    async upload(path, filename, start) {
        await uploadFile(`http://${this.host}:${this.uploadPort}/upload/${encodeURIComponent(filename)}`, { path, filename });
        if (!start) return;
        await this.connect();
        this.send({ method: 'set', params: { opGcodeFile: `printprt:${GCODE_DIR}${filename}`, enableSelfTest: 0 } });
    }

    /**
     * Escribe el material de una ranura de la CFS (`set modifyMaterial`, lo mismo que hace el panel de Creality Print al editar una ranura):
     * `boxId` de la caja, `id` de la ranura, tipo, marca, nombre, color `#0RRGGBB`, temperaturas y presión (se conserva la que ya tenía).
     * `slot` es el número global (caja por 4 más ranura). SIN CONFIRMAR con equipo real: el `boxId` (se usa el `id` de la caja) y la presión.
     */
    async setSlot(slot, { type, vendor, name, color, minTemp, maxTemp }) {
        await this.connect();
        const unit = Math.floor(slot / 4);
        const id = slot % 4;
        const boxes = (this.boxs?.materialBoxs ?? []).filter((b) => b.type !== 1);
        const box = boxes[unit];
        if (!box) throw new DriverError('Esa ranura no existe en esta impresora');
        const current = (box.materials ?? []).find((m) => m.id === id);
        if (!current) throw new DriverError('Esa ranura no existe en esta impresora');
        this.send({
            method: 'set',
            params: {
                modifyMaterial: {
                    boxId: Number.isFinite(box.id) ? box.id : unit,
                    id,
                    rfid: '',
                    type,
                    vendor,
                    name: name || `${vendor} ${type}`.trim(),
                    color: color ? `#0${color}` : '',
                    minTemp: minTemp + 1e-8,
                    maxTemp: maxTemp + 1e-8,
                    pressure: current.pressure ?? 0,
                },
            },
        });
        // La impresora confirma empujando la CFS nueva: se la pide de inmediato.
        this.send({ method: 'get', params: { boxsInfo: 1 } });
    }

    async poll() {
        await this.connect();
        await this.firstState();
        // La CFS no la empuja sola: se la vuelve a pedir en cada vuelta.
        this.send({ method: 'get', params: { boxsInfo: 1 } });
        const d = this.data;
        const state = Number(d.state);
        const status = STATES[state] ?? 'idle';
        const progress = num(Number(d.printProgress));
        const out = {
            status,
            progress_percent: status === 'finished' ? 100 : progress === null ? null : round1(progress),
            nozzle_temp: round1(num(parseFloat(d.nozzleTemp))),
            nozzle_target_temp: num(parseFloat(d.targetNozzleTemp)),
            bed_temp: round1(num(parseFloat(d.bedTemp0))),
            bed_target_temp: num(parseFloat(d.targetBedTemp0)),
            current_layer: num(Number(d.layer)),
            total_layers: num(Number(d.TotalLayer)),
            gcode_file: d.printFileName ? String(d.printFileName).split('/').pop() : null,
        };
        const left = num(Number(d.printLeftTime));
        if (status === 'printing' && left !== null && left > 0) out.remaining_minutes = Math.round(left / 60);

        const ams = this.slots();
        if (ams) out.ams = ams;

        return out;
    }

    /** Ranuras de la CFS (y el carrete externo): `boxsInfo.materialBoxs[]`; `type` 0 = caja CFS, 1 = carrete externo. */
    slots() {
        const boxes = Array.isArray(this.boxs?.materialBoxs) ? this.boxs.materialBoxs : null;
        if (!boxes) return null;
        const trays = [];
        let unit = 0;
        for (const box of boxes) {
            const materials = Array.isArray(box.materials) ? box.materials : [];
            if (box.type === 1) continue; // carrete externo: el monitor no lo muestra todavía
            materials.slice(0, 4).forEach((m, i) => trays.push(this.tray(m, unit, Number.isFinite(m.id) ? m.id : i)));
            unit += 1;
        }
        if (trays.length === 0) return null;
        const active = trays.find((t) => t.active);

        return { active: active ? active.slot : 255, trays, external: null };
    }

    tray(m, unit, slot) {
        const raw = String(m.color ?? '');
        const color = raw.length === 8 ? `#${raw.slice(2, 8)}` : raw.length === 7 ? raw : null;
        const type = String(m.type ?? '');
        const empty = !type && !color;
        const t = { unit, slot: unit * 4 + slot, type: empty ? '' : type, sub: empty ? '' : String(m.vendor ?? '').replace(/^Generic$/i, ''), color: empty ? null : color, remain: num(Number(m.percent)), active: m.selected === 1, empty, present: !empty };
        return t;
    }

    /**
     * Una foto de la cámara. Confirmado en el panel de Creality Print: las que no son WebRTC (`webrtcSupport` en 0, como la K1) sirven MJPEG en
     * `http://<ip>:8080/?action=stream`, el de mjpg-streamer, así que la foto suelta es `/?action=snapshot`. Las que informan `webrtcSupport` (K2 y más
     * nuevas) usan WebRTC en `:8000/call/webrtc_local`: se lo recibe con `WebRtcCamera` (necesita ffmpeg). SIN CONFIRMAR con equipo real.
     */
    async snapshot() {
        if (!this.lastMessageAt) {
            await this.connect();
            await this.firstState();
        }
        if (Number(this.data.webrtcSupport) === 1) {
            this.cam ??= new WebRtcCamera(this.host, { port: Number(this.printer.options?.webrtc_port) || 8000 });

            return this.cam.frame();
        }

        return getJpeg(`http://${this.host}:8080/?action=snapshot`);
    }

    stop() {
        this.cam?.stop();
        this.cam = null;
        try {
            this.ws?.close();
        } catch {
            // ya estaba cerrado
        }
        this.ws = null;
    }
}
