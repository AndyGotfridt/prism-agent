#!/usr/bin/env node
/**
 * Impresoras de mentira para probar el puente sin equipo (docs/PLAN-IMPRESORAS-BETA.md). Levanta tres servidores en esta computadora que
 * hablan como OctoPrint, Moonraker (Klipper / Snapmaker U1) y FlashForge (AD5X). Se cargan en la ficha de Impresoras con IP 127.0.0.1 y su puerto:
 *
 *   OctoPrint   127.0.0.1:5080   clave de API:  octo-test-key
 *   Moonraker   127.0.0.1:7125   (sin clave)   4 cabezales, como la U1
 *   FlashForge  127.0.0.1:8898   serie: SN-TEST   código de verificación: 1234   (estación de 4 ranuras, como la AD5X)
 *
 * Uso:  node spikes/mock-printers.mjs [--auto]
 *   Por defecto la impresora queda en el estado que le pidas; con --auto cicla solo (reposo, preparando, imprimiendo, terminada).
 * Cambiar el estado en vivo (los tres a la vez):
 *   curl -X POST http://127.0.0.1:9099/state/printing      (idle | preparing | printing | paused | finished | failed)
 *   curl -X POST http://127.0.0.1:9099/fault/lan-off       (FlashForge: modo LAN apagado)   · /fault/bad-key (clave mala en los tres)
 *   curl -X POST http://127.0.0.1:9099/fault/none          (todo normal)
 * Sólo escucha en 127.0.0.1 (los puertos 5000 y 9000 se evitan a propósito: los usan AirPlay de macOS y php-fpm). Son inventos: no prueban nada de lo que no sepamos de las impresoras reales.
 */
import { createServer } from 'node:http';

const auto = process.argv.includes('--auto');
let state = 'idle';
let fault = 'none';
let startedAt = Date.now();

const CYCLE = ['idle', 'preparing', 'printing', 'finished'];
const current = () => (auto ? CYCLE[Math.floor((Date.now() - startedAt) / 20_000) % CYCLE.length] : state);
const progress = () => {
    const s = current();
    if (s === 'printing' || s === 'paused') return Math.min(0.99, ((Date.now() - startedAt) % 100_000) / 100_000);
    return s === 'finished' ? 1 : 0;
};
const hot = () => ['printing', 'paused', 'preparing'].includes(current());
const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};
const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => ok(b)); });

// OctoPrint ---------------------------------------------------------------
let appkeyAt = null;
createServer(async (req, res) => {
    // Plugin Application Keys: el pedido se «acepta» solo a los 8 segundos (en OctoPrint real lo acepta la persona en su pantalla).
    if (req.url.startsWith('/plugin/appkeys/request')) {
        if (req.method === 'POST') { appkeyAt = Date.now(); return json(res, 201, { app_token: 'mock-token-12345' }); }
        if (appkeyAt === null) return json(res, 404, {});
        return Date.now() - appkeyAt > 8_000 ? json(res, 200, { api_key: 'octo-test-key' }) : json(res, 202, {});
    }
    if (fault === 'bad-key' || req.headers['x-api-key'] !== 'octo-test-key') return json(res, 403, {});
    const s = current();
    if (req.method === 'POST' && req.url.startsWith('/api/job')) {
        const b = JSON.parse((await body(req)) || '{}');
        if (!['printing', 'paused'].includes(s)) return json(res, 409, {});
        if (b.command === 'cancel') { state = 'idle'; startedAt = Date.now(); } else if (b.command === 'pause') { state = b.action === 'resume' ? 'printing' : 'paused'; }
        res.writeHead(204); return res.end();
    }
    if (req.url.startsWith('/api/job')) {
        const text = { idle: 'Operational', preparing: 'Printing', printing: 'Printing', paused: 'Paused', finished: 'Operational', failed: 'Error' }[s];
        return json(res, 200, { state: text, job: { file: { name: s === 'idle' ? null : 'soporte_prueba.gcode' } }, progress: { completion: progress() * 100, printTimeLeft: Math.round((1 - progress()) * 3600) } });
    }
    if (req.url.startsWith('/api/printer')) return json(res, 200, { temperature: { tool0: { actual: hot() ? 214.6 : 27, target: hot() ? 215 : 0 }, bed: { actual: hot() ? 59.8 : 25, target: hot() ? 60 : 0 } } });
    json(res, 404, {});
}).listen(5080, '127.0.0.1');

// Moonraker (Snapmaker U1) ---------------------------------------------------
createServer((req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/printer/print/')) {
        if (!['printing', 'paused'].includes(current())) return json(res, 400, {});
        const act = req.url.split('/').pop();
        state = act === 'pause' ? 'paused' : act === 'resume' ? 'printing' : 'idle'; startedAt = Date.now();
        return json(res, 200, { result: 'ok' });
    }
    if (req.url.startsWith('/printer/info')) return json(res, 200, { result: { state: 'ready', software_version: 'v0.12.0-mock' } });
    if (req.url.startsWith('/printer/objects/query')) {
        if (fault === 'bad-key') return json(res, 401, {});
        const s = current();
        const st = { idle: 'standby', preparing: 'printing', printing: 'printing', paused: 'paused', finished: 'complete', failed: 'error' }[s];

        return json(res, 200, { result: { status: {
            print_stats: { state: st, filename: s === 'idle' ? '' : 'u1_prueba.gcode', print_duration: progress() * 3600, info: { current_layer: Math.round(progress() * 150), total_layer: 150 } },
            display_status: { progress: progress() },
            extruder: { temperature: hot() ? 219.7 : 26, target: hot() ? 220 : 0 },
            heater_bed: { temperature: hot() ? 64.9 : 25, target: hot() ? 65 : 0 },
            print_task_config: {
                filament_vendor: ['Snapmaker', 'Snapmaker', 'Generic', 'NONE'], filament_type: ['PLA', 'PETG', 'TPU', 'NONE'], filament_sub_type: ['Basic', 'HF', 'NONE', 'NONE'],
                filament_color_rgba: ['E4572EFF', '1D3557FF', 'F1FAEEFF', '000000FF'], filament_exist: [true, true, true, false],
            },
        } } });
    }
    json(res, 404, {});
}).listen(7125, '127.0.0.1');

// FlashForge (AD5X) -------------------------------------------------------------
createServer(async (req, res) => {
    const a = JSON.parse((await body(req)) || '{}');
    if (fault === 'lan-off') return json(res, 200, { code: -2, message: 'LAN mode off' });
    if (fault === 'bad-key' || a.serialNumber !== 'SN-TEST' || a.checkCode !== '1234') return json(res, 200, { code: 1, message: 'Mismatch' });
    if (!req.url.startsWith('/detail')) return json(res, 200, { code: 0 });
    const s = current();
    const status = { idle: 'ready', preparing: 'heating', printing: 'printing', paused: 'paused', finished: 'completed', failed: 'error' }[s];

    json(res, 200, { code: 0, detail: {
        status, printProgress: progress(), printLayer: Math.round(progress() * 120), targetPrintLayer: 120, printDuration: Math.round(progress() * 3600),
        printFileName: s === 'idle' ? '' : 'ad5x_prueba.gx', rightTemp: hot() ? 215.3 : 26, rightTargetTemp: hot() ? 215 : 0, platTemp: hot() ? 60.1 : 25, platTargetTemp: hot() ? 60 : 0, chamberTemp: 31,
        hasMatlStation: 1,
        matlStationInfo: { slotCnt: 4, currentSlot: 2, slotInfos: [
            { slotId: 1, hasFilament: true, materialName: 'PLA', materialColor: '#E4572E' },
            { slotId: 2, hasFilament: true, materialName: 'PETG', materialColor: '#1D3557' },
            { slotId: 3, hasFilament: true, materialName: 'PLA', materialColor: '#F1FAEE' },
            { slotId: 4, hasFilament: false, materialName: '', materialColor: '' },
        ] },
    } });
}).listen(8898, '127.0.0.1');

// Control -------------------------------------------------------------------------
createServer((req, res) => {
    const [, kind, value] = req.url.split('/');
    if (kind === 'state' && ['idle', 'preparing', 'printing', 'paused', 'finished', 'failed'].includes(value)) { state = value; startedAt = Date.now(); return json(res, 200, { state }); }
    if (kind === 'fault' && ['none', 'lan-off', 'bad-key'].includes(value)) { fault = value; return json(res, 200, { fault }); }
    json(res, 404, { error: 'usá /state/<estado> o /fault/<falla>' });
}).listen(9099, '127.0.0.1');

console.log(`Impresoras de mentira listas${auto ? ' (modo automático)' : ''}:
  OctoPrint   127.0.0.1:5080  clave octo-test-key
  Moonraker   127.0.0.1:7125  sin clave
  FlashForge  127.0.0.1:8898  serie SN-TEST, código 1234
  Control     curl -X POST http://127.0.0.1:9099/state/printing   (o /fault/lan-off, /fault/bad-key, /fault/none)`);
