/**
 * Impresora de mentira para ver el monitor sin equipo (docs/PLAN-IMPRESORAS-BETA.md, fase 1). Se prende con
 * HEXPRINT_BRIDGE_SIMULATE=1 en el agente: todas las impresoras de otras marcas asignadas al puente pasan a ser esta.
 * Ciclo de ~2 minutos: reposo, calentando, imprimiendo (el progreso sube), terminada. Lleva 4 ranuras de filamento.
 */
const CYCLE_S = 120;
const SLOTS = [
    { type: 'PLA', sub: 'PLA Basic', color: '#E4572E', remain: 82 },
    { type: 'PETG', sub: 'PETG HF', color: '#1D3557', remain: 45 },
    { type: 'PLA', sub: 'PLA Matte', color: '#F1FAEE', remain: 100 },
    { type: '', sub: '', color: null, remain: null },
];

export class SimulatorDriver {
    constructor(printer) {
        this.printer = printer;
        this.startedAt = Date.now() - (printer.id % 7) * 15_000; // que varias no vayan en fase
    }

    async probe() {
        return { ok: true, info: 'Simulador' };
    }

    async poll() {
        const t = ((Date.now() - this.startedAt) / 1000) % CYCLE_S;
        let status = 'idle';
        let progress = 0;
        if (t >= 10 && t < 25) status = 'preparing';
        else if (t >= 25 && t < 100) {
            status = 'printing';
            progress = ((t - 25) / 75) * 100;
        } else if (t >= 100 && t < 115) {
            status = 'finished';
            progress = 100;
        }
        const printing = status === 'printing' || status === 'preparing';
        const active = Math.floor(((Date.now() / 1000) / 40) % 3); // cambia de ranura cada tanto

        return {
            status,
            progress_percent: Math.round(progress * 10) / 10,
            remaining_minutes: printing ? Math.max(1, Math.round(((100 - progress) / 100) * 75 / 60 * 10)) : 0,
            nozzle_temp: printing ? 215 : 28,
            nozzle_target_temp: printing ? 215 : 0,
            bed_temp: printing ? 60 : 25,
            bed_target_temp: printing ? 60 : 0,
            current_layer: printing ? Math.round(progress * 1.2) : null,
            total_layers: printing ? 120 : null,
            gcode_file: printing || status === 'finished' ? 'simulacion_soporte.gcode' : null,
            ams: {
                active: status === 'printing' ? active : 255,
                trays: SLOTS.map((s, i) => ({ unit: 0, slot: i, ...s, empty: s.type === '', active: status === 'printing' && i === active, present: s.type !== '' })),
                external: null,
            },
        };
    }

    stop() {}
}
