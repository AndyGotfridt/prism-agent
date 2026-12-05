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
    constructor({ info, onConnected, onOpenConfig }) {
        this.info = info;
        this.onConnected = onConnected;
        this.onOpenConfig = onOpenConfig;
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
            return res.end(PAGE);
        }
        if (route === 'GET api/state') return this.send(res, 200, { ...this.info(), busy: this.busy, error: this.error, flow: this.flow });

        if (req.method === 'POST') {
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

            if (route === 'POST api/open-config') {
                this.onOpenConfig(body.tab === 'drive' ? 'drive' : 'slicer');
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

const PAGE = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar · HexPrint Agent</title>
<style>
 body{font:15px/1.5 -apple-system,"Segoe UI",sans-serif;background:#f3f4f6;color:#111827;margin:0;padding:32px 16px}main{max-width:720px;margin:auto}
 .card{background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px;margin-bottom:12px}h1{font-size:22px;margin:0 0 4px}p{margin:4px 0}.m{color:#6b7280;font-size:13px}
 input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font:inherit}
 button{font:600 14px inherit;border:0;border-radius:8px;padding:11px 18px;background:#111827;color:#fff;cursor:pointer;margin-top:12px}button:disabled{opacity:.5}
 .two{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:600px){.two{grid-template-columns:1fr}}.two .card{text-align:center;margin:0}
 img{width:200px;height:200px;margin-top:10px}.code{font:700 20px ui-monospace,monospace;letter-spacing:3px}.ok{color:#15803d;font-weight:600}.bad{background:#fef2f2;color:#991b1b;border-radius:8px;padding:10px 12px;margin-bottom:12px}
 .row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-top:1px solid #f3f4f6}.row button{margin:0}
 [hidden]{display:none!important}
</style></head><body><main>
<div class="bad" id="error" hidden></div>
<section id="out" hidden>
 <div class="card"><h1>Conectá HexPrint Agent</h1><p class="m">Vinculá esta computadora con tu taller para importar modelos y sincronizar carpetas.</p>
  <p><label><b>Dirección de tu taller</b><input id="url" placeholder="mitaller.hexprint.app"></label></p></div>
 <div class="two">
  <div class="card"><b>En esta computadora</b><p class="m">Se abre tu taller para que autorices.</p><button id="login">Iniciar sesión</button></div>
  <div class="card"><b>Con el celular</b><p class="m">Escaneá el código y aprobá desde el teléfono.</p>
   <button id="qr">Mostrar código QR</button>
   <div id="flow" hidden><img id="img" alt="Código QR"><p class="code" id="code"></p><p class="m" id="link"></p></div></div>
 </div>
</section>
<section id="in" hidden>
 <div class="card"><h1 id="hello">Listo</h1><p class="ok" id="where"></p>
  <div class="row"><div><b>Importación de modelos</b><div class="m" id="folder"></div></div><button data-tab="slicer">Cambiar carpeta</button></div>
  <div class="row" id="drive" hidden><div><b>Sincronización con Drive</b><div class="m">Tus carpetas y Google Drive, al día.</div></div><button data-tab="drive">Configurar</button></div>
 </div>
</section>
</main><script>
var $=function(id){return document.getElementById(id)};
function post(path,body){return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.message);return d})})}
function fail(e){$('error').textContent=e.message;$('error').hidden=false}
function go(path){$('error').hidden=true;post(path,{url:$('url').value}).then(load).catch(fail)}
$('login').onclick=function(){go('api/login')};$('qr').onclick=function(){go('api/qr')};
document.querySelectorAll('[data-tab]').forEach(function(b){b.onclick=function(){post('api/open-config',{tab:b.dataset.tab}).catch(fail)}});
var filled=false;
function load(){return fetch('api/state').then(function(r){return r.json()}).then(function(s){
 $('in').hidden=!s.connected;$('out').hidden=s.connected;
 if(!filled){$('url').value=s.url||'';filled=true}
 $('error').hidden=!s.error;if(s.error)$('error').textContent=s.error;
 $('flow').hidden=!s.flow;$('qr').hidden=!!s.flow;
 if(s.flow){$('img').hidden=!s.flow.qr;if(s.flow.qr)$('img').src=s.flow.qr;$('code').textContent=s.flow.code;$('link').textContent=(s.flow.qr?'O entrá a ':'Desde el celular entrá a ')+s.flow.link}
 if(s.connected){$('hello').textContent=s.user?'Listo, '+s.user:'Listo';$('where').textContent='Esta computadora quedó conectada con '+s.url+'.';$('folder').textContent=s.folder||'';$('drive').hidden=!s.drive}
}).catch(function(){})}
load();setInterval(load,2000);
</script></body></html>`;
