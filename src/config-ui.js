import { setLanguage } from './i18n.js';
import { page } from './ui-page.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { ApiError } from './api.js';
import { pickFolder } from './folder-picker.js';
import { readLogTail } from './log-tail.js';
import { warn } from './log.js';

/**
 * Pantalla de configuración local de «Carpetas a Drive» (menú del ícono → Configurar…).
 *
 * Un servidor mínimo en 127.0.0.1 (puerto al azar, con un secreto en la ruta) que sirve una
 * página y reenvía sus pedidos a /api/agent/v1/drive-syncs con el token del agente: la página
 * nunca ve el token. Sirve para dar de alta carpetas nuevas (explorando Drive) y para los
 * ajustes de cada una sin abrir Prisma en la web. El server sigue siendo la fuente de verdad.
 */
export class ConfigUi {
    /** @param {() => import('./api.js').Api | null} getApi */
    constructor(getApi, { onChange, logPath, progress, prefs, drive, home, action } = {}) {
        this.home = home ?? (() => ({}));
        this.action = action ?? (() => {});
        this.drive = drive ?? (() => true);
        this.getApi = getApi;
        this.logPath = logPath ?? (() => null);
        this.progress = progress ?? (() => ({}));
        this.prefs = prefs ?? { get: () => ({}), set: () => ({}), onChange: () => {} };
        this.onChange = onChange ?? (() => {});
        this.server = null;
        this.secret = randomBytes(16).toString('hex');
        this.url = null;
    }

    /** Levanta el servidor la primera vez y devuelve la URL de la pantalla. */
    async ensure() {
        if (this.url) return this.url;

        await new Promise((resolve, reject) => {
            this.server = createServer((req, res) => this.handle(req, res).catch((err) => this.fail(res, 500, err.message)));
            this.server.once('error', reject);
            this.server.listen(0, '127.0.0.1', () => {
                this.url = `http://127.0.0.1:${this.server.address().port}/${this.secret}/`;
                this.server.unref();
                resolve();
            });
        });

        return this.url;
    }

    close() {
        this.server?.close();
        this.server = null;
        this.url = null;
    }

    fail(res, status, message) {
        if (res.headersSent) return res.end();
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ message }));
    }

    async handle(req, res) {
        // Sólo desde este equipo y con el secreto: protege de otras páginas abiertas en el navegador
        // (Host: contra DNS rebinding; el secreto: contra pedidos a ciegas al puerto).
        const port = this.server.address().port;
        if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) return this.fail(res, 403, 'Host no permitido.');

        const url = new URL(req.url, `http://127.0.0.1:${port}`);
        const prefix = `/${this.secret}/`;
        if (!url.pathname.startsWith(prefix)) return this.fail(res, 404, 'No encontrado.');
        const path = url.pathname.slice(prefix.length);

        if (path === '' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            res.end(page('config'));
            return;
        }

        if (path === 'api/lang' && req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            setLanguage(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').lang);
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('{"ok":true}');
            return;
        }

        if (path === 'api/modules' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ drive: this.drive() }));
            return;
        }

        // Inicio y Ajustes: estado del agente y las mismas acciones del menú del ícono.
        if (path === 'api/home' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(this.home()));
            return;
        }

        if (path === 'api/action' && req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const ok = this.action(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
            res.writeHead(ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: Boolean(ok) }));
            return;
        }

        if (path === 'api/progress' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(this.progress()));
            return;
        }

        if (path === 'api/prefs' && ['GET', 'PUT'].includes(req.method)) {
            let body = this.prefs.get();
            if (req.method === 'PUT') {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                body = this.prefs.set(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
                this.prefs.onChange();
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(body));
            return;
        }

        if (path === 'api/log' && req.method === 'GET') {
            const file = this.logPath();
            let body;
            try {
                if (!file) throw new Error('Estás ejecutando en modo terminal: el log es la terminal donde corre el agente.');
                body = { ...readLogTail(file, 300_000), file };
            } catch (err) {
                body = { text: '', truncated: false, message: err.message };
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify(body));
            return;
        }

        if (path === 'api/pick-folder' && req.method === 'POST') {
            const picked = await pickFolder(null, { timeoutMs: 180_000 });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ path: picked }));
            return;
        }

        // Todo lo demás se reenvía al server (sólo /drive-syncs… y /slicer-settings).
        if ((path.startsWith('api/drive-syncs') || path === 'api/slicer-settings') && ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
            const api = this.getApi();
            if (!api) return this.fail(res, 401, 'Sin sesión en el agente.');

            let json;
            if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const raw = Buffer.concat(chunks).toString('utf8');
                json = raw ? JSON.parse(raw) : {};
            }

            try {
                const target = `/${path.slice(4)}${url.search}`;
                const { data } = await api.request(req.method, target, json === undefined ? {} : { json });
                if (req.method !== 'GET') this.onChange();
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(data ?? { ok: true }));
            } catch (err) {
                const status = err instanceof ApiError && err.status ? err.status : 502;
                warn(`Config UI: ${err.message}`);
                this.fail(res, status, err.message);
            }
            return;
        }

        this.fail(res, 404, 'No encontrado.');
    }
}

