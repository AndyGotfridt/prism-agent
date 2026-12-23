import { setLanguage } from './i18n.js';
import { page } from './ui-page.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { checkServer, deviceMeta, login, saveSession } from './login.js';
import { warn } from './log.js';

/**
 * Bienvenida: pantalla local que se abre cuando el agente arranca sin sesión. Pide la dirección del taller y
 * ofrece vincular desde esta computadora o con el celular (QR, mismo flujo por código que `login --device`).
 * Sólo en 127.0.0.1 y con un secreto en la ruta, como la pantalla de configuración.
 */
export class WelcomeUi {
    /** @param {{ info: () => object, onConnected: (url: string) => Promise<void>, onOpenConfig: (tab: string) => void }} hooks */
    constructor({ info, onConnected, onOpenConfig, onSetting }) {
        this.info = info;
        this.onConnected = onConnected;
        this.onOpenConfig = onOpenConfig;
        this.onSetting = onSetting;
        this.secret = randomBytes(16).toString('hex');
        this.url = null;
        this.busy = false;
        this.error = null;
        this.flow = null; // { qr, code, link } mientras se espera el celular
        this.attempt = 0; // un intento nuevo cancela el sondeo anterior
    }

    async ensure() {
        if (this.url) return this.url;

        await new Promise((resolve, reject) => {
            const server = createServer((req, res) => this.handle(req, res).catch((err) => this.send(res, 500, { message: err.message })));
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                this.port = server.address().port;
                this.url = `http://127.0.0.1:${this.port}/${this.secret}/`;
                server.unref();
                resolve();
            });
        });

        return this.url;
    }

    send(res, status, body) {
        if (res.headersSent) return res.end();
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    }

    async handle(req, res) {
        if (req.headers.host !== `127.0.0.1:${this.port}` && req.headers.host !== `localhost:${this.port}`) return this.send(res, 403, { message: 'Host no permitido.' });
        const path = new URL(req.url, this.url).pathname;
        const prefix = `/${this.secret}/`;
        if (!path.startsWith(prefix)) return this.send(res, 404, { message: 'No encontrado.' });
        const route = `${req.method} ${path.slice(prefix.length)}`;

        if (route === 'GET ') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            return res.end(page('welcome'));
        }
        if (route === 'GET api/state') return this.send(res, 200, { ...this.info(), busy: this.busy, error: this.error, flow: this.flow });

        if (req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

            if (route === 'POST api/lang') {
                setLanguage(body.lang);
                return this.send(res, 200, { ok: true });
            }
            if (route === 'POST api/open-config') {
                this.onOpenConfig({ drive: 'drive', home: 'home' }[body.tab] ?? 'slicer');
                return this.send(res, 200, { ok: true });
            }
            // Ajustes opcionales del último paso del asistente (abrir al encender, ventanita de Drive).
            if (route === 'POST api/setting') {
                if (!['autostart', 'popup'].includes(body.key) || typeof body.value !== 'boolean') return this.send(res, 422, { message: 'Ajuste no válido.' });
                this.onSetting?.(body.key, body.value);
                return this.send(res, 200, { ok: true });
            }
            // Con sesión no se cambia de taller desde acá: primero hay que cerrarla.
            if (this.info().connected) return this.send(res, 409, { message: 'Esta computadora ya está conectada.' });
            if (route === 'POST api/login') return this.start(res, body.url, (url) => this.browserLogin(url));
            if (route === 'POST api/qr') return this.start(res, body.url, (url, attempt) => this.qrLogin(url, attempt));
        }

        return this.send(res, 404, { message: 'No encontrado.' });
    }

    start(res, input, run) {
        let url;
        try {
            url = normalizeUrl(input);
        } catch (err) {
            return this.send(res, 422, { message: err.message });
        }

        const attempt = ++this.attempt;
        this.busy = true;
        this.error = null;
        this.flow = null;
        run(url, attempt)
            .catch((err) => {
                if (attempt !== this.attempt) return;
                warn(`Welcome: ${err.message}`);
                this.error = err.message;
                this.flow = null;
            })
            .finally(() => {
                if (attempt === this.attempt) this.busy = false;
            });

        return this.send(res, 202, { ok: true });
    }

    async browserLogin(url) {
        await login({ url, quiet: true });
        await this.onConnected(url);
    }

    async qrLogin(url, attempt) {
        const api = await checkServer(url);
        const { data: flow } = await api.post('/device/code', deviceMeta());
        if (attempt !== this.attempt) return;
        this.flow = { qr: flow.qr_svg ?? null, code: flow.user_code, link: flow.verification_uri };

        const deadline = Date.now() + flow.expires_in * 1000;
        while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, (flow.interval ?? 5) * 1000));
            if (attempt !== this.attempt) return;
            let reply;
            try {
                ({ data: reply } = await api.post('/device/token', { device_code: flow.device_code }));
            } catch (err) {
                if (err.status === 403) throw new Error('Se canceló la autorización.');
                if (err.status === 410) break;
                if (err.retryable) continue;
                throw err;
            }
            if (reply?.status === 'pending') continue;
            if (attempt !== this.attempt) return;
            await saveSession(url, reply);
            this.flow = null;
            await this.onConnected(url);
            return;
        }
        throw new Error('El código venció. Pedí uno nuevo.');
    }
}

/** `auma.hexprint.app` → `https://auma.hexprint.app`. Sin cifrar sólo en direcciones de prueba. */
export function normalizeUrl(input) {
    let value = String(input ?? '').trim();
    if (value === '') throw new Error('Escribí la dirección de tu taller.');
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error('Esa dirección no es válida.');
    }
    if (url.protocol === 'http:' && !/^(localhost|127\.0\.0\.1)$|\.test$/i.test(url.hostname)) url.protocol = 'https:';

    return url.origin;
}
