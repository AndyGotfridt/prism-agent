import { spawn, spawnSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RTCPeerConnection, RTCRtpCodecParameters } from 'werift';
import { DriverError } from './http.js';
import { log, warn } from '../../log.js';

/**
 * Cámara por WebRTC de las Creality nuevas (K2 y más). El panel de Creality Print lo hace así (resources/web/deviceMgr y print_manage/App/SendToPrinter.cpp):
 * se arma una oferta SDP de sólo recibir video, se la manda a `POST http://<ip>:8000/call/webrtc_local` como `base64({"type":"offer","sdp":...})` con
 * `Content-Type: plain/text`, y la impresora contesta `base64({"type":"answer","sdp":...})`. Acá el video llega como RTP (librería `werift`, JS puro) y se lo pasa
 * por UDP local a `ffmpeg`, que lo decodifica y devuelve un JPEG por segundo. Hace falta `ffmpeg` en la computadora del agente (la imagen Docker lo trae).
 * Probado con una impresora de mentira que habla WebRTC (tools/prism-agent/spikes). SIN CONFIRMAR con una Creality real: el códec que elige (se ofrecen H264 y VP8),
 * si pide el token de video (modo seguro, `https` y `videoToken`: no se soporta todavía) y si el puerto 8000 es el de todas.
 * Mientras se pide la foto la conexión queda abierta; sin pedidos por 30 segundos se cierra sola.
 */
const IDLE_MS = 30_000;
const FIRST_FRAME_MS = 15_000;

let ffmpegOk;
/** ¿Hay un `ffmpeg` en el PATH? Se pregunta una vez. */
export function hasFfmpeg() {
    ffmpegOk ??= spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;

    return ffmpegOk;
}

const codecs = () => [
    new RTCRtpCodecParameters({
        mimeType: 'video/H264',
        clockRate: 90000,
        payloadType: 102,
        rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }],
        parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    }),
    new RTCRtpCodecParameters({ mimeType: 'video/VP8', clockRate: 90000, payloadType: 96, rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }] }),
];

/** Un puerto UDP libre de esta computadora (ffmpeg escucha en uno fijo que dice el SDP). */
async function freeUdpPort() {
    for (let i = 0; i < 20; i++) {
        const port = 50_000 + Math.floor(Math.random() * 10_000);
        const ok = await new Promise((resolve) => {
            const s = createSocket('udp4');
            s.once('error', () => resolve(false));
            s.bind(port, '127.0.0.1', () => s.close(() => resolve(true)));
        });
        if (ok) return port;
    }
    throw new DriverError('No encontré un puerto libre para la cámara');
}

export class WebRtcCamera {
    constructor(host, { port = 8000 } = {}) {
        this.url = `http://${host}:${port}/call/webrtc_local`;
        this.pc = null;
        this.ff = null;
        this.sock = null;
        this.sdpFile = null;
        this.last = null;
        this.starting = null;
        this.idle = null;
    }

    /** La última foto; si todavía no hay conexión la arma (la primera tarda unos segundos). */
    async frame() {
        clearTimeout(this.idle);
        this.idle = setTimeout(() => this.stop(), IDLE_MS);
        this.idle.unref?.();
        if (!this.pc) await (this.starting ??= this.start().finally(() => { this.starting = null; }));
        const until = Date.now() + FIRST_FRAME_MS;
        while (!this.last && Date.now() < until) await new Promise((r) => setTimeout(r, 150));
        if (!this.last) {
            this.stop();
            throw new DriverError('La cámara se conectó pero no mandó imagen todavía');
        }

        return this.last;
    }

    async start() {
        if (!hasFfmpeg()) throw new DriverError('Para ver la cámara de esta Creality hace falta tener ffmpeg instalado en la computadora del agente (en la imagen de Docker ya viene incluido)');
        this.last = null;
        const pc = new RTCPeerConnection({ codecs: { audio: [], video: codecs() } });
        this.pc = pc;
        try {
            const tr = pc.addTransceiver('video', { direction: 'recvonly' });
            const port = await freeUdpPort();
            this.sock = createSocket('udp4');
            let pliSent = false;
            tr.onTrack.subscribe((track) => {
                track.onReceiveRtp.subscribe((rtp) => {
                    this.sock?.send(rtp.serialize(), port, '127.0.0.1');
                    // Un cuadro clave apenas empieza: sin él ffmpeg no puede decodificar hasta el próximo (puede tardar segundos).
                    if (!pliSent) {
                        pliSent = true;
                        try { tr.receiver.sendRtcpPLI(rtp.header.ssrc); } catch { /* no todas las versiones lo permiten */ }
                    }
                });
            });
            pc.connectionStateChange.subscribe((s) => {
                if (s === 'closed' || s === 'failed' || s === 'disconnected') this.stop();
            });

            await pc.setLocalDescription(await pc.createOffer());
            const answer = await this.signal(pc.localDescription.sdp);
            await pc.setRemoteDescription({ type: 'answer', sdp: answer });

            const media = /^m=video \d+ \S+ (\d+)/m.exec(answer);
            const pt = media ? media[1] : '102';
            const codec = new RegExp(`^a=rtpmap:${pt} ([A-Za-z0-9]+)/90000`, 'm').exec(answer)?.[1] ?? 'H264';
            const fmtp = codec.toUpperCase() === 'H264' ? `a=fmtp:${pt} packetization-mode=1;profile-level-id=42e01f\r\n` : '';
            this.sdpFile = join(tmpdir(), `hexprint-webrtc-${process.pid}-${port}.sdp`);
            writeFileSync(this.sdpFile, `v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=creality\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=video ${port} RTP/AVP ${pt}\r\na=rtpmap:${pt} ${codec}/90000\r\n${fmtp}`);
            this.runFfmpeg();
            log(`Puente: cámara WebRTC de ${this.url} (${codec})`);
        } catch (err) {
            this.stop();
            throw err instanceof DriverError ? err : new DriverError(`No se pudo abrir la cámara: ${err?.message ?? err}`);
        }
    }

    async signal(sdp) {
        let res;
        try {
            res = await fetch(this.url, {
                method: 'POST',
                headers: { 'Content-Type': 'plain/text' },
                body: Buffer.from(JSON.stringify({ type: 'offer', sdp })).toString('base64'),
                signal: AbortSignal.timeout(15_000),
            });
        } catch {
            throw new DriverError('La cámara de la impresora no contestó (revisá que esté prendida)');
        }
        if (!res.ok) throw new DriverError(`La cámara respondió ${res.status}`);
        try {
            const answer = JSON.parse(Buffer.from((await res.text()).trim(), 'base64').toString());
            if (typeof answer?.sdp !== 'string') throw new Error('sin sdp');

            return answer.sdp;
        } catch {
            throw new DriverError('La cámara contestó algo que no entiendo (¿pide un token de video?)');
        }
    }

    /** ffmpeg decodifica el video que llega por UDP y deja un JPEG por segundo en la salida estándar. */
    runFfmpeg() {
        const ff = spawn('ffmpeg', [
            '-loglevel', 'error', '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '65536', '-analyzeduration', '500000', '-protocol_whitelist', 'file,udp,rtp',
            '-i', this.sdpFile, '-an', '-vf', "fps=1,scale='min(960,iw)':-2", '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1',
        ], { windowsHide: true });
        this.ff = ff;
        let buf = Buffer.alloc(0);
        const SOI = Buffer.from([0xff, 0xd8]);
        const EOI = Buffer.from([0xff, 0xd9]);
        ff.stdout.on('data', (d) => {
            buf = Buffer.concat([buf, d]);
            for (;;) {
                const s = buf.indexOf(SOI);
                if (s < 0) { buf = Buffer.alloc(0); break; }
                const e = buf.indexOf(EOI, s + 2);
                if (e < 0) { buf = buf.subarray(s); break; }
                this.last = Buffer.from(buf.subarray(s, e + 2));
                buf = buf.subarray(e + 2);
            }
        });
        ff.stderr.on('data', () => {}); // los avisos de «falta el cuadro clave» del arranque no son errores
        ff.on('error', (err) => { warn(`Puente: ffmpeg de la cámara falló: ${err.message}`); this.stop(); });
        ff.on('close', () => { if (this.ff === ff) this.ff = null; });
    }

    stop() {
        clearTimeout(this.idle);
        try { this.ff?.kill(); } catch { /* ya terminó */ }
        try { this.sock?.close(); } catch { /* ya cerrado */ }
        try { this.pc?.close(); } catch { /* ya cerrada */ }
        if (this.sdpFile) rmSync(this.sdpFile, { force: true });
        this.ff = this.sock = this.pc = this.sdpFile = null;
    }
}
