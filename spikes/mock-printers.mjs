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
 * Cambiar el estado en vivo (todos a la vez):
 *   curl -X POST http://127.0.0.1:9099/state/printing      (idle | preparing | printing | paused | finished | failed)
 *   curl -X POST http://127.0.0.1:9099/fault/lan-off       (FlashForge: modo LAN apagado)   · /fault/bad-key (clave mala en los tres)
 *   curl -X POST http://127.0.0.1:9099/fault/none          (todo normal)
 * Sólo escucha en 127.0.0.1 (los puertos 5000 y 9000 se evitan a propósito: los usan AirPlay de macOS y php-fpm). Son inventos: no prueban nada de lo que no sepamos de las impresoras reales.
 */
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { WebSocketServer } from 'ws';

const auto = process.argv.includes('--auto');
// MOCK_OFFSET=100 corre todo en otros puertos (5180, 7225, 8998…): para probar sin pisar otro servidor de mentira que ya esté corriendo.
const OFF = Number(process.env.MOCK_OFFSET || 0);
let state = 'idle';
let fault = 'none';
let startedAt = Date.now();

// Foto de la «cámara» (un degradé): lo que sirven los tres en sus caminos de cámara.
const JPEG = Buffer.from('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', 'base64');
const photo = (res) => { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(JPEG); };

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
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<html><title>OctoPrint</title></html>'); } // la página de entrada, sin clave
    if (req.url.startsWith('/webcam/')) return photo(res); // el proxy de OctoPi sirve la cámara sin clave
    if (fault === 'bad-key' || req.headers['x-api-key'] !== 'octo-test-key') return json(res, 403, {});
    const s = current();
    if (req.url.startsWith('/plugin/DisplayLayerProgress/values')) return json(res, 200, { layer: { current: String(Math.round(progress() * 120)), total: '120' } });
    if (req.url.startsWith('/api/settings')) return json(res, 200, { webcam: { snapshotUrl: `http://127.0.0.1:${5080 + OFF}/webcam/?action=snapshot` } });
    // Subir un G-code (multipart): si pide `print=true`, la impresora empieza. En reposo y nada más; si ya imprime, 409 como OctoPrint.
    if (req.method === 'POST' && req.url.startsWith('/api/files/local')) {
        const raw = await body(req);
        if (['printing', 'paused'].includes(s)) return json(res, 409, {});
        if (/name="print"\r\n\r\ntrue/.test(raw)) { state = 'printing'; startedAt = Date.now(); }
        return json(res, 201, { done: true });
    }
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
}).listen(5080 + OFF, '127.0.0.1');

// Moonraker (Snapmaker U1) ---------------------------------------------------
createServer(async (req, res) => {
    if (req.url.startsWith('/webcam/')) return photo(res);
    if (req.url.startsWith('/server/info')) return json(res, 200, { result: { klippy_state: 'ready', moonraker_version: 'mock' } });
    if (req.url.startsWith('/server/files/metadata')) return json(res, 200, { result: { layer_count: 150, layer_height: 0.2, first_layer_height: 0.2, object_height: 30, estimated_time: 3600 } });
    if (req.url.startsWith('/server/webcams/list')) return json(res, 200, { result: { webcams: [{ name: 'u1', enabled: true, snapshot_url: '/webcam/?action=snapshot' }] } });
    if (req.method === 'POST' && req.url.startsWith('/server/files/upload')) {
        const raw = await body(req);
        if (['printing', 'paused'].includes(current())) return json(res, 409, {});
        if (/name="print"\r\n\r\ntrue/.test(raw)) { state = 'printing'; startedAt = Date.now(); }
        return json(res, 201, { result: { item: { path: 'archivo.gcode' } }, print_started: true });
    }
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
            print_stats: { state: st, filename: s === 'idle' ? '' : 'u1_prueba.gcode', print_duration: progress() * 3600, info: { current_layer: null, total_layer: null } },
            display_status: { progress: progress() },
            toolhead: { position: [100, 100, 0.2 + progress() * 29.8, 0] },
            extruder: { temperature: hot() ? 219.7 : 26, target: hot() ? 220 : 0 },
            heater_bed: { temperature: hot() ? 64.9 : 25, target: hot() ? 65 : 0 },
            print_task_config: {
                filament_vendor: ['Snapmaker', 'Snapmaker', 'Generic', 'NONE'], filament_type: ['PLA', 'PETG', 'TPU', 'NONE'], filament_sub_type: ['Basic', 'HF', 'NONE', 'NONE'],
                filament_color_rgba: ['E4572EFF', '1D3557FF', 'F1FAEEFF', '000000FF'], filament_exist: [true, true, true, false],
            },
        } } });
    }
    json(res, 404, {});
}).listen(7125 + OFF, '127.0.0.1');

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
}).listen(8898 + OFF, '127.0.0.1');

// FlashForge, comandos de texto en 8899 (Adventurer 5M y anteriores): cada línea se contesta con «ok»; con ~M28 <bytes> <ruta> la impresora espera esos
// bytes crudos, y ~M23 <ruta> la pone a imprimir. Es lo que se lee de Orca-Flashforge (Flashforge.cpp, TCPConsole.cpp).
tcpServer((sock) => {
    let pending = ''; let remaining = 0; let name = '';
    sock.on('data', (chunk) => {
        if (remaining > 0) {
            const take = Math.min(remaining, chunk.length); remaining -= take; chunk = chunk.subarray(take);
            if (chunk.length === 0) return;
        }
        pending += chunk.toString('latin1');
        let i;
        while ((i = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, i).trim(); pending = pending.slice(i + 1);
            if (!line) continue;
            if (line.startsWith('~M28')) { const [, n, path] = line.split(' '); remaining = Number(n); name = path; sock.write(`CMD M28 Received.\r\nok\r\n`); const rest = Buffer.from(pending, 'latin1'); pending = ''; if (rest.length) { remaining -= Math.min(remaining, rest.length); } continue; }
            if (line.startsWith('~M23') && !['printing', 'paused'].includes(current())) { state = 'printing'; startedAt = Date.now(); }
            sock.write(`CMD ${line.split(' ')[0].slice(1)} Received.\r\nok\r\n`);
        }
    });
    sock.on('error', () => {});
}).on('error', () => console.log('  (el puerto 8899 está ocupado: sin comandos de texto de FlashForge)')).listen(8899 + OFF, '127.0.0.1');

// Cámara de la FlashForge (8080, como mjpg-streamer). Si el puerto está ocupado, se omite.
createServer((req, res) => photo(res)).on('error', () => console.log('  (el puerto 8080 está ocupado: sin cámara de FlashForge ni Creality)')).listen(8080 + OFF, '127.0.0.1');

// Creality (K1, K2…): websocket JSON en 9999 y subida HTTP /upload/<nombre> en el mismo puerto (en la real, el 80). Con la opción `upload_port` del
// driver apuntando acá. Es lo que se lee del panel web de Creality Print: los nombres de los campos no están probados con una impresora real.
const CR_STATE = { idle: 0, preparing: 1, printing: 1, paused: 5, finished: 2, failed: 3 };
const crBoxs = {
    materialBoxs: [
        { id: 0, type: 0, materialBoxName: 'CFS', materials: [
            { id: 0, color: '#0ff0000', type: 'PLA', vendor: 'Creality', percent: 80, selected: 1, state: 1 },
            { id: 1, color: '#000ff00', type: 'PETG', vendor: 'Generic', percent: 55, selected: 0, state: 1 },
            { id: 2, color: '#00000ff', type: 'PLA', vendor: 'Creality', percent: 20, selected: 0, state: 1 },
            { id: 3, color: '', type: '', vendor: '', percent: 0, selected: 0, state: 0 },
        ] },
    ],
    name: 'CFS',
};
const crStatus = () => ({
    model: 'F001', hostname: 'K2-mock', webrtcSupport: process.env.MOCK_WEBRTC === '1' ? 1 : 0, state: CR_STATE[current()], deviceState: hot() ? 1 : 0,
    nozzleTemp: String(hot() ? 218.4 : 24.1), targetNozzleTemp: hot() ? 220 : 0, bedTemp0: String(hot() ? 59.8 : 23.5), targetBedTemp0: hot() ? 60 : 0,
    printProgress: Math.round(progress() * 100), printFileName: current() === 'idle' ? '' : '/usr/data/printer_data/gcodes/soporte_prueba.gcode',
    layer: Math.round(progress() * 120), TotalLayer: 120, printJobTime: Math.round(progress() * 3600), printLeftTime: Math.round((1 - progress()) * 3600),
});
const crServer = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/upload/')) {
        await body(req);
        if (['printing', 'paused'].includes(current())) return json(res, 409, {});
        return json(res, 200, { code: 0 });
    }
    if (req.url.startsWith('/info')) return json(res, 200, { model: 'F001', mac: '00:11:22:33:44:55', wssPort: 9999 + OFF, videoPort: 8000 });
    json(res, 404, {});
});
const crWs = new WebSocketServer({ server: crServer });
crWs.on('connection', (sock) => {
    const push = () => { if (sock.readyState === 1) sock.send(JSON.stringify(crStatus())); };
    push();
    const timer = setInterval(push, 1000);
    sock.on('close', () => clearInterval(timer));
    sock.on('message', (raw) => {
        let m; try { m = JSON.parse(String(raw)); } catch { return; }
        const p = m.params ?? {};
        if (m.method === 'set' && p.modifyMaterial) {
            const mm = p.modifyMaterial; const slot = crBoxs.materialBoxs[0].materials.find((x) => x.id === mm.id);
            if (slot) Object.assign(slot, { type: mm.type, vendor: mm.vendor, color: mm.color, percent: mm.type ? 100 : 0, state: mm.type ? 1 : 0 });
        }
        if (m.method === 'get' && p.boxsInfo) sock.send(JSON.stringify({ boxsInfo: crBoxs }));
        if (m.method === 'set' && 'pause' in p && ['printing', 'paused'].includes(current())) { state = p.pause ? 'paused' : 'printing'; }
        if (m.method === 'set' && p.stop && ['printing', 'paused'].includes(current())) { state = 'idle'; startedAt = Date.now(); }
        if (m.method === 'set' && typeof p.opGcodeFile === 'string' && p.opGcodeFile.startsWith('printprt:') && !['printing', 'paused'].includes(current())) { state = 'printing'; startedAt = Date.now(); }
        push();
    });
});
// MOCK_WEBRTC=1: la Creality de mentira dice que usa WebRTC y sirve video de prueba (ffmpeg, H264) en 8000 como la real: POST /call/webrtc_local con la oferta SDP en base64.
if (process.env.MOCK_WEBRTC === '1') {
    const { createSocket } = await import('node:dgram');
    const { spawn } = await import('node:child_process');
    const { RTCPeerConnection, MediaStreamTrack, RtpPacket, RTCRtpCodecParameters } = await import('werift');
    createServer(async (req, res) => {
        const raw = await body(req);
        const { sdp } = JSON.parse(Buffer.from(raw.trim(), 'base64').toString());
        const pc = new RTCPeerConnection({ codecs: { audio: [], video: [new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, payloadType: 102, rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }], parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' })] } });
        const track = new MediaStreamTrack({ kind: 'video' });
        await pc.setRemoteDescription({ type: 'offer', sdp });
        pc.addTrack(track);
        await pc.setLocalDescription(await pc.createAnswer());
        const pt = pc.getTransceivers()[0].codecs[0]?.payloadType ?? 102;
        const sock = createSocket('udp4'); const port = 56000 + Math.floor(Math.random() * 3000); sock.bind(port, '127.0.0.1');
        sock.on('message', (m) => { const p = RtpPacket.deSerialize(m); p.header.payloadType = pt; track.writeRtp(p); });
        const ff = spawn('ffmpeg', ['-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10', '-c:v', 'libx264', '-profile:v', 'baseline', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p', '-g', '10', '-bsf:v', 'dump_extra=freq=keyframe', '-f', 'rtp', '-payload_type', '102', `rtp://127.0.0.1:${port}`]);
        pc.connectionStateChange.subscribe((s) => { if (['closed', 'disconnected', 'failed'].includes(s)) { ff.kill(); try { sock.close(); } catch { /* ya cerrado */ } } });
        res.end(Buffer.from(JSON.stringify({ type: 'answer', sdp: pc.localDescription.sdp })).toString('base64'));
    }).on('error', () => console.log('  (el puerto 8000 está ocupado: sin video WebRTC)')).listen(8000 + OFF, '127.0.0.1');
}
crServer.on('error', () => console.log('  (el puerto 9999 está ocupado: sin Creality)')).listen(9999 + OFF, '127.0.0.1');

// Control -------------------------------------------------------------------------
createServer((req, res) => {
    const [, kind, value] = req.url.split('/');
    if (kind === 'state' && ['idle', 'preparing', 'printing', 'paused', 'finished', 'failed'].includes(value)) { state = value; startedAt = Date.now(); return json(res, 200, { state }); }
    if (kind === 'fault' && ['none', 'lan-off', 'bad-key'].includes(value)) { fault = value; return json(res, 200, { fault }); }
    json(res, 404, { error: 'usá /state/<estado> o /fault/<falla>' });
}).listen(9099 + OFF, '127.0.0.1');

console.log(`Impresoras de mentira listas${auto ? ' (modo automático)' : ''}:
  OctoPrint   127.0.0.1:5080  clave octo-test-key
  Moonraker   127.0.0.1:7125  sin clave
  FlashForge  127.0.0.1:8898  serie SN-TEST, código 1234
  Creality    127.0.0.1:9999  (CFS de 4 ranuras; para subir archivos, opción upload_port igual al puerto)
  Control     curl -X POST http://127.0.0.1:9099/state/printing   (o /fault/lan-off, /fault/bad-key, /fault/none)`);
