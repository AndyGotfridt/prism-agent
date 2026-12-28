import { createDriver } from './drivers/index.js';

const ACTIVE_STATES = new Set(['printing', 'preparing', 'paused']);
const ACTIVE_EVERY_MS = 3_000;
const IDLE_EVERY_MS = 10_000;

/**
 * Enlace con una impresora de otra marca (BETA): hace lo mismo que `MqttLink` para Bambu, pero con un driver que sondea
 * (HTTP o WebSocket) en vez de escuchar MQTT. Tiene la misma forma que ese enlace (`dirty`, `active`, `takeIfDirty`, `summary`),
 * así el puente los trata igual; lo que reporta es `telemetry` ya normalizada, no el JSON crudo de la impresora.
 */
export class DriverLink {
    constructor(printer) {
        this.printer = printer;
        this.driver = createDriver(printer);
        this.connected = false;
        this.error = this.driver ? null : 'Este agente todavía no sabe hablar con esta marca: actualizalo';
        this.lastReportAt = null;
        this.dirty = false;
        this.status = 'idle';
        this.telemetry = null;
        this.timer = null;
        this.polling = false;
        this.stopped = false;
    }

    start() {
        if (!this.driver) return;
        const loop = async () => {
            if (this.stopped) return;
            await this.pollOnce();
            if (this.stopped) return;
            this.timer = setTimeout(loop, this.active ? ACTIVE_EVERY_MS : IDLE_EVERY_MS);
            this.timer.unref?.();
        };
        loop();
    }

    async pollOnce() {
        if (this.polling) return;
        this.polling = true;
        try {
            this.telemetry = await this.driver.poll();
            this.status = this.telemetry?.status ?? 'idle';
            this.connected = true;
            this.error = null;
            this.lastReportAt = Date.now();
            this.dirty = true;
        } catch (err) {
            this.connected = false;
            this.error = err?.message ?? String(err);
        } finally {
            this.polling = false;
        }
    }

    get active() {
        return this.connected && ACTIVE_STATES.has(this.status);
    }

    takeIfDirty() {
        if (!this.dirty || !this.telemetry) return null;
        this.dirty = false;

        return this.telemetry;
    }

    markDirty() {
        this.dirty = true;
    }

    summary() {
        return { id: this.printer.id, connected: this.connected, last_report_at: this.lastReportAt, error: this.connected ? null : this.error, firmware: null, driver: this.printer.driver };
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.timer = null;
        this.driver?.stop?.();
        this.connected = false;
    }
}
