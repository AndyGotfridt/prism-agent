import { DriverError, cameraUrls, getJson, num, round1, sendCommand, snapshotFrom, uploadFile } from './http.js';

/**
 * Moonraker (Klipper): sirve para la Snapmaker U1 y cualquier Klipper. Sólo lectura, `GET /printer/objects/query`, puerto 7125.
 * Documentado en moonraker.readthedocs.io (printer_objects): `print_stats` (state: standby, printing, paused, complete, error,
 * cancelled; filename; info.current_layer y total_layer, que los pone el G-code), `display_status.progress` (0 a 1),
 * `extruder`, `extruder1`..., `heater_bed`, `virtual_sdcard.progress`. Un objeto que no existe se omite sin error.
 * Filamento por cabezal de la Snapmaker U1: confirmado leyendo el código de su laminador (Snapmaker/OrcaSlicer, src/slic3r/Utils/GatewayDevice.cpp,
 * sólo lectura): el objeto `print_task_config` trae una lista por cabezal (mismo índice en todas): filament_vendor, filament_type, filament_sub_type,
 * filament_color_rgba (o filament_color) y filament_exist. SIN CONFIRMAR: que el laminador lo pida por Moonraker (usa un servicio «gateway» propio)
 * y la clave API (`X-Api-Key`, sólo hace falta si la IP no es de confianza). Hay que verificarlo con una U1 real. Si no está el objeto, no hay ranuras.
 */
const STATES = { standby: 'idle', printing: 'printing', paused: 'paused', complete: 'finished', error: 'failed', cancelled: 'failed' };

export class MoonrakerDriver {
    constructor(printer) {
        this.printer = printer;
        const [host, port] = String(printer.lan_ip).split(':');
        this.base = `http://${host}:${port || 7125}`;
        this.headers = printer.options?.api_key ? { 'X-Api-Key': String(printer.options.api_key) } : {};
    }

    async probe() {
        const info = await getJson(`${this.base}/printer/info`, { headers: this.headers });
        const r = info?.result ?? {};

        return { ok: r.state === 'ready', info: `Klipper ${r.software_version ?? ''} (${r.state ?? 'sin estado'})`.trim() };
    }

    /**
     * Sube un G-code y, si `start`, lo empieza: `POST /server/files/upload` multipart con `file` y `print=true` (documentado en moonraker.readthedocs.io,
     * file_manager; el laminador de Snapmaker lo hace igual). La raíz es la de G-code por omisión.
     */
    async upload(path, filename, start) {
        await uploadFile(`${this.base}/server/files/upload`, { path, filename, fields: { root: 'gcodes', print: start ? 'true' : 'false' }, headers: this.headers });
    }

    /** Pausar, reanudar o cancelar: `POST /printer/print/pause|resume|cancel` (documentado en moonraker.readthedocs.io, printer_administration). */
    async control(action) {
        const path = { pause: 'pause', resume: 'resume', stop: 'cancel' }[action];
        if (!path) throw new DriverError('Esta impresora no sabe hacer eso desde HexPrint');
        await sendCommand(`${this.base}/printer/print/${path}`, { headers: this.headers });
    }

    /**
     * Una foto de la cámara. La dirección sale de `GET /server/webcams/list` (`snapshot_url` de la primera cámara activa, documentado en
     * moonraker.readthedocs.io, webcams; suele ser relativa y salir por el puerto 80); si no hay, `/webcam/?action=snapshot`.
     */
    async snapshot() {
        if (this.camUrl) return snapshotFrom(this, []);
        const host = this.base.replace(/^http:\/\//, '').split(':')[0];
        let reported = null;
        try {
            const list = (await getJson(`${this.base}/server/webcams/list`, { headers: this.headers }))?.result?.webcams ?? [];
            reported = list.find((w) => w.enabled !== false && w.snapshot_url)?.snapshot_url ?? null;
        } catch {
            // sin lista de cámaras: se prueba el camino habitual
        }

        const urls = cameraUrls(host, reported, '/webcam/?action=snapshot');
        // Una dirección relativa puede estar servida por el propio Moonraker y no por el puerto 80: se prueba al final.
        if (typeof reported === 'string' && reported.startsWith('/')) urls.push(`${this.base}${reported}`);

        return snapshotFrom(this, urls);
    }

    async poll() {
        const query = 'print_stats&display_status&extruder&heater_bed&virtual_sdcard&toolhead=position&print_task_config=filament_vendor,filament_type,filament_sub_type,filament_color_rgba,filament_exist';
        const res = await getJson(`${this.base}/printer/objects/query?${query}`, { headers: this.headers });
        const s = res?.result?.status ?? {};
        const stats = s.print_stats ?? {};
        const status = STATES[stats.state] ?? 'idle';

        const progress = num(s.display_status?.progress) ?? num(s.virtual_sdcard?.progress);
        const percent = status === 'finished' ? 100 : progress === null ? null : round1(progress * 100);
        const layers = stats.info ?? {};
        const out = {
            status,
            progress_percent: percent,
            nozzle_temp: round1(num(s.extruder?.temperature)),
            nozzle_target_temp: num(s.extruder?.target),
            bed_temp: round1(num(s.heater_bed?.temperature)),
            bed_target_temp: num(s.heater_bed?.target),
            current_layer: num(layers.current_layer),
            total_layers: num(layers.total_layer),
            gcode_file: stats.filename || null,
        };

        // Capas y tiempo: lo que el G-code informa (`SET_PRINT_STATS_INFO`) casi nunca está; los datos del archivo (metadatos que Moonraker lee del
        // laminado) lo completan: cantidad de capas, altura de capa y el tiempo estimado por el laminador.
        const active = status === 'printing' || status === 'paused';
        const meta = active && stats.filename ? await this.metadata(stats.filename) : null;
        if (meta && !out.total_layers) {
            const total = num(meta.layer_count) ?? (num(meta.object_height) && num(meta.layer_height) ? Math.round((meta.object_height - (num(meta.first_layer_height) ?? meta.layer_height)) / meta.layer_height) + 1 : null);
            const z = num(s.toolhead?.position?.[2]);
            const lh = num(meta.layer_height);
            if (total && total > 0) {
                out.total_layers = total;
                // Sin la capa que informa el G-code: se la calcula con la altura del cabezal (aproximada: un salto en Z puede adelantarla una capa).
                if (!out.current_layer && z !== null && lh) out.current_layer = Math.min(total, Math.max(1, Math.round((z - (num(meta.first_layer_height) ?? lh)) / lh) + 1));
            }
        }

        // Tiempo restante: el del laminador (estimado menos lo que lleva) y el que sale del avance; si hay los dos, el promedio.
        const done = num(stats.print_duration);
        if (status === 'printing' && done !== null) {
            const byProgress = progress && progress > 0.02 ? done / progress - done : null;
            const est = num(meta?.estimated_time);
            const bySlicer = est !== null && est > done ? est - done : null;
            const parts = [byProgress, bySlicer].filter((v) => v !== null);
            if (parts.length) out.remaining_minutes = Math.max(0, Math.round(parts.reduce((a, b) => a + b, 0) / parts.length / 60));
        }

        const ams = this.slots(s.print_task_config);
        if (ams) out.ams = ams;

        return out;
    }

    /**
     * Datos del archivo que se imprime: `GET /server/files/metadata?filename=` (documentado en moonraker.readthedocs.io, file_manager): `layer_count`,
     * `layer_height`, `first_layer_height`, `object_height`, `estimated_time`. Se pide una vez por archivo (y se recuerda el «no hay»).
     */
    async metadata(filename) {
        if (this.metaFor === filename) return this.meta;
        this.metaFor = filename;
        this.meta = null;
        try {
            this.meta = (await getJson(`${this.base}/server/files/metadata?filename=${encodeURIComponent(filename)}`, { headers: this.headers }))?.result ?? null;
        } catch {
            // sin metadatos: quedan las capas y el tiempo que informe el G-code o el avance
        }

        return this.meta;
    }

    /** Filamento por cabezal (Snapmaker U1), si la impresora lo informa. Sin confirmar con equipo real. */
    slots(config) {
        const types = Array.isArray(config?.filament_type) ? config.filament_type : null;
        if (!types || types.length === 0) return null;
        const colors = Array.isArray(config.filament_color_rgba) ? config.filament_color_rgba : [];
        const exist = Array.isArray(config.filament_exist) ? config.filament_exist : [];

        return {
            active: 255,
            trays: types.slice(0, 8).map((type, i) => {
                const present = exist[i] === undefined ? null : Boolean(exist[i]);
                const empty = !type || present === false;
                const rgba = String(colors[i] ?? '').replace(/^#/, '');

                const vendor = String(config.filament_vendor?.[i] ?? '');
                const subType = String(config.filament_sub_type?.[i] ?? '');
                const sub = [vendor, subType].filter((v) => v && v !== 'NONE').join(' ');

                return { unit: 0, slot: i, type: empty ? '' : String(type), sub: empty ? '' : sub, color: empty || rgba.length < 6 ? null : `#${rgba.slice(0, 6)}`, empty, active: false, present };
            }),
            external: null,
        };
    }

    stop() {}
}
