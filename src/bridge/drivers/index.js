import { CrealityDriver } from './creality.js';
import { FlashforgeDriver } from './flashforge.js';
import { MoonrakerDriver } from './moonraker.js';
import { OctoPrintDriver } from './octoprint.js';
import { SimulatorDriver } from './simulator.js';

/**
 * Drivers de impresoras que no son Bambu (docs/PLAN-IMPRESORAS-BETA.md). Cada uno tiene `probe()` y `poll()`
 * (la telemetría ya normalizada, con la forma que acepta `POST /bridge/reports` en `telemetry`) y `stop()`.
 * OctoPrint, Moonraker, FlashForge y Creality (websocket local).
 */
const REAL = { octoprint: OctoPrintDriver, moonraker: MoonrakerDriver, flashforge: FlashforgeDriver, creality: CrealityDriver };

/** HEXPRINT_BRIDGE_SIMULATE=1: todas pasan a ser el simulador, para ver el monitor sin equipo. */
export function simulating() {
    return process.env.HEXPRINT_BRIDGE_SIMULATE === '1';
}

/** @returns {{ probe: () => Promise<object>, poll: () => Promise<object>, stop: () => void } | null} null = este agente no sabe hablar con esa marca todavía */
export function createDriver(printer) {
    if (simulating()) return new SimulatorDriver(printer);
    const Driver = REAL[printer.driver];

    return Driver ? new Driver(printer) : null;
}
