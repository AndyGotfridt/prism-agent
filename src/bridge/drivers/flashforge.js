import { DriverError, getJpeg, num, postJson, round1 } from './http.js';

/**
 * FlashForge (Adventurer 5M, 5M Pro, AD5X): `POST :8898/detail` con `serialNumber` y `checkCode` en el cuerpo, y el modo LAN prendido en la
 * pantalla. Sólo lectura. API NO oficial: la especificación de la comunidad (Parallel-7, flashforge-api-docs) y lo que usa NextSpool Connect.
 * Confirmado en esa especificación: la respuesta siempre es HTTP 200 y el resultado va en `code` (0 bien, 1 serie o código mal, 2 ocupada,
 * -2 modo LAN apagado); campos de `/detail` (status, printProgress, printLayer, targetPrintLayer, printDuration, printFileName, rightTemp, leftTemp,
 * platTemp, chamberTemp, y en la AD5X `matlStationInfo.slotInfos` con slotId desde 1, hasFilament, materialName, materialColor).
 * SIN CONFIRMAR: los valores de `status` (la especificación no los lista: se reconocen los que ve NextSpool, y uno desconocido cuenta como preparando),
 * si `printProgress` viene de 0 a 1 o en por ciento (se aceptan los dos) y qué es exactamente `estimatedTime` (por eso el tiempo restante se calcula
 * con lo que lleva y el avance). Hay que verificarlo con una impresora real.
 */
const STATES = {
    ready: 'idle',
    printing: 'printing',
    pausing: 'paused',
    pause: 'paused',
    paused: 'paused',
    completed: 'finished',
    canceling: 'failed',
    cancel: 'failed',
    error: 'failed',
    busy: 'preparing',
    heating: 'preparing',
    calibrate_doing: 'preparing',
    downloading: 'preparing',
    sending: 'preparing',
    unzipping: 'preparing',
    cloud_slicing: 'preparing',
};

export class FlashforgeDriver {
    constructor(printer) {
        this.printer = printer;
        const [host, port] = String(printer.lan_ip).split(':');
        this.base = `http://${host}:${port || 8898}`;
        this.auth = { serialNumber: String(printer.options?.serial ?? ''), checkCode: String(printer.options?.check_code ?? '') };
    }

    async detail() {
        const res = await postJson(`${this.base}/detail`, this.auth);
        const code = Number(res?.code);
        if (code === 1) throw new DriverError('El número de serie o el código de verificación no coinciden', { auth: true });
        if (code === -2) throw new DriverError('Activá el modo de red local (modo LAN) en la pantalla de la impresora');
        if (code !== 0) throw new DriverError(`La impresora respondió: ${res?.message ?? res?.code ?? 'algo que no entiendo'}`);

        return res.detail ?? {};
    }

    /**
     * Una foto de la cámara. SIN CONFIRMAR con una impresora real: según la comunidad la AD5X sirve MJPEG en el puerto 8080 (`/?action=stream`);
     * se prueba la foto suelta del mismo servidor (`/?action=snapshot`, como en mjpg-streamer).
     */
    async snapshot() {
        const host = this.base.replace(/^http:\/\//, '').split(':')[0];

        return getJpeg(`http://${host}:8080/?action=snapshot`);
    }

    async probe() {
        const d = await this.detail();

        return { ok: true, info: `FlashForge (${d.status ?? 'sin estado'})` };
    }

    async poll() {
        const d = await this.detail();
        const raw = String(d.status ?? '').toLowerCase();
        const status = STATES[raw] ?? (raw ? 'preparing' : 'idle');

        let progress = num(d.printProgress);
        if (progress !== null) progress = progress > 1 ? progress / 100 : progress;
        const percent = status === 'finished' ? 100 : progress === null ? null : round1(Math.min(1, Math.max(0, progress)) * 100);

        const out = {
            status,
            progress_percent: percent,
            nozzle_temp: round1(num(d.rightTemp) ?? num(d.leftTemp)),
            nozzle_target_temp: num(d.rightTargetTemp) ?? num(d.leftTargetTemp),
            bed_temp: round1(num(d.platTemp)),
            bed_target_temp: num(d.platTargetTemp),
            chamber_temp: num(d.chamberTemp),
            current_layer: num(d.printLayer),
            total_layers: num(d.targetPrintLayer),
            gcode_file: d.printFileName || null,
        };

        // Tiempo restante: el que sale del avance y, si la impresora informa el estimado del laminador (`estimatedTime`, SIN CONFIRMAR en equipo real), el promedio.
        const done = num(d.printDuration);
        if (status === 'printing' && done !== null) {
            const byProgress = progress && progress > 0.02 ? done / progress - done : null;
            const est = num(d.estimatedTime);
            const bySlicer = est !== null && est > done ? est - done : null;
            const parts = [byProgress, bySlicer].filter((v) => v !== null);
            if (parts.length) out.remaining_minutes = Math.max(0, Math.round(parts.reduce((a, b) => a + b, 0) / parts.length / 60));
        }

        const ams = this.slots(d);
        if (ams) out.ams = ams;

        return out;
    }

    /** Estación de materiales de la AD5X (4 ranuras, slotId desde 1). Las demás no la tienen. */
    slots(d) {
        const station = d.matlStationInfo;
        if (!d.hasMatlStation && !station) return null;
        const infos = Array.isArray(station?.slotInfos) ? station.slotInfos : [];
        if (infos.length === 0) return null;
        const current = num(station.currentSlot);

        return {
            active: 255,
            trays: infos
                .filter((s) => num(s?.slotId) >= 1)
                .slice(0, 8)
                .map((s) => {
                    const n = num(s.slotId);
                    const empty = s.hasFilament === false || !s.materialName;
                    const color = String(s.materialColor ?? '').replace(/^#/, '');

                    return { unit: 0, slot: n - 1, type: empty ? '' : String(s.materialName), sub: '', color: empty || !/^[0-9a-fA-F]{6}/.test(color) ? null : `#${color.slice(0, 6)}`, empty, active: current === n, present: s.hasFilament === undefined ? null : Boolean(s.hasFilament) };
                }),
            external: null,
        };
    }

    stop() {}
}
