import { DriverError, cameraUrls, getJson, num, round1, sendCommand, snapshotFrom, uploadFile } from './http.js';

/**
 * OctoPrint (docs/PLAN-IMPRESORAS-BETA.md). Sólo lectura: `GET /api/job` y `GET /api/printer`, con la clave API en `X-Api-Key`.
 * Documentado en docs.octoprint.org (api/job, api/printer, api/general): `/api/printer` responde 409 si no está operativa;
 * sin clave válida, 403. No informa capas (sólo con plugins) ni qué bobina lleva: un solo extrusor, sin ranuras.
 * Sin confirmar en la documentación: la lista de valores de `state` (se reconocen por texto) y `chamber` en `/api/printer`.
 * El pedido de clave por la propia impresora (plugin AppKeys) queda para después: por ahora la clave se escribe a mano.
 */
export class OctoPrintDriver {
    constructor(printer) {
        this.printer = printer;
        const [host, port] = String(printer.lan_ip).split(':');
        this.base = `http://${host}:${port || 80}`;
        this.headers = printer.options?.api_key ? { 'X-Api-Key': String(printer.options.api_key) } : {};
    }

    async probe() {
        const job = await getJson(`${this.base}/api/job`, { headers: this.headers });

        return { ok: true, info: `OctoPrint (${job?.state ?? 'sin estado'})` };
    }

    /**
     * Sube un G-code y, si `start`, lo empieza: `POST /api/files/local` multipart con `file`, `select=true` y `print=true` (documentado en
     * docs.octoprint.org, api/files; el laminador de Snapmaker lo hace igual). Responde 409 si la impresora no está lista, 415 si no es G-code.
     */
    async upload(path, filename, start) {
        await uploadFile(`${this.base}/api/files/local`, { path, filename, fields: { select: 'true', print: start ? 'true' : 'false' }, headers: this.headers });
    }

    /**
     * Pausar, reanudar o cancelar: `POST /api/job` con `{ command: 'pause', action: 'pause' | 'resume' }` o `{ command: 'cancel' }`
     * (documentado en docs.octoprint.org, api/job). Responde 409 si no hay un trabajo en curso.
     */
    async control(action) {
        const body = { pause: { command: 'pause', action: 'pause' }, resume: { command: 'pause', action: 'resume' }, stop: { command: 'cancel' } }[action];
        if (!body) throw new DriverError('Esta impresora no sabe hacer eso desde HexPrint');
        await sendCommand(`${this.base}/api/job`, { body, headers: this.headers });
    }

    /**
     * Una foto de la cámara. La dirección sale de `GET /api/settings` (`webcam.snapshotUrl`, documentado); si no la dice, el camino habitual de
     * OctoPrint (`/webcam/?action=snapshot`, que sirve el proxy del puerto 80). Sin cámara configurada en OctoPrint, la foto no llega y se avisa.
     */
    async snapshot() {
        if (this.camUrl) return snapshotFrom(this, []);
        let reported = null;
        try {
            reported = (await getJson(`${this.base}/api/settings`, { headers: this.headers }))?.webcam?.snapshotUrl;
        } catch {
            // sin permiso para leer los ajustes: se prueba el camino habitual
        }

        return snapshotFrom(this, cameraUrls(this.base.replace(/^http:\/\//, '').split(':')[0], reported, '/webcam/?action=snapshot'));
    }

    async poll() {
        const job = await getJson(`${this.base}/api/job`, { headers: this.headers });
        const raw = String(job?.state ?? '').toLowerCase();
        const completion = num(job?.progress?.completion);
        const file = job?.job?.file?.name ?? null;

        // OctoPrint está, pero no está conectado a la impresora (cable o puerto): no hay estado que mostrar.
        if (raw.startsWith('offline')) throw new DriverError('OctoPrint no está conectado a la impresora (revisá el cable y el puerto en OctoPrint)');

        let status = 'idle';
        if (raw.includes('paus')) status = 'paused';
        else if (raw.includes('printing') || raw.includes('resuming') || raw.includes('cancelling') || raw.includes('finishing')) status = 'printing';
        else if (raw.includes('error') || raw.includes('failed')) status = 'failed';
        else if (raw.startsWith('operational') && file && completion !== null && completion >= 99.9) status = 'finished';

        // Las temperaturas: sin conexión a la impresora (409) siguen sin dato, no es un error del OctoPrint.
        let nozzle = null;
        let nozzleTarget = null;
        let bed = null;
        let bedTarget = null;
        try {
            const printer = await getJson(`${this.base}/api/printer?exclude=sd,storage`, { headers: this.headers });
            const t = printer?.temperature ?? {};
            const tool = t.tool0 ?? {};
            nozzle = num(tool.actual);
            nozzleTarget = num(tool.target);
            bed = num(t.bed?.actual);
            bedTarget = num(t.bed?.target);
        } catch (err) {
            if (err instanceof DriverError && err.auth) throw err;
        }

        const left = num(job?.progress?.printTimeLeft);
        const active = status === 'printing' || status === 'paused';
        const layers = active ? await this.layers() : null;

        return {
            status,
            progress_percent: status === 'finished' ? 100 : round1(completion),
            remaining_minutes: active && left !== null ? Math.max(0, Math.round(left / 60)) : null,
            nozzle_temp: nozzle,
            nozzle_target_temp: nozzleTarget,
            bed_temp: bed,
            bed_target_temp: bedTarget,
            gcode_file: file,
            ...(layers ? { current_layer: layers.current, total_layers: layers.total } : {}),
        };
    }

    /**
     * Capas: OctoPrint no las informa por sí solo. Con el plugin «Display Layer Progress» (opcional) se leen de `GET /plugin/DisplayLayerProgress/values`
     * (`layer.current` y `layer.total`; valores como «-» mientras no se sabe). SIN CONFIRMAR con un OctoPrint real. Si el plugin no está, se deja de pedir.
     */
    async layers() {
        if (this.noLayers) return null;
        try {
            const v = await getJson(`${this.base}/plugin/DisplayLayerProgress/values`, { headers: this.headers });
            const current = Number.parseInt(v?.layer?.current, 10);
            const total = Number.parseInt(v?.layer?.total, 10);

            return Number.isFinite(current) && Number.isFinite(total) && total > 0 ? { current, total } : null;
        } catch (err) {
            if (err instanceof DriverError && err.status === 404) this.noLayers = true;

            return null;
        }
    }

    stop() {}
}
