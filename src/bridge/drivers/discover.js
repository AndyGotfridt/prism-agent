import { networkInterfaces } from 'node:os';
import { connect } from 'node:net';

/**
 * `driver.discover`: buscar impresoras de otras marcas en la red del taller (el botón «Buscar en mi red» de la ficha). Recorre las direcciones de la red
 * local de esta computadora (hasta 254 por red, sólo las privadas) y prueba, en cada una, los puertos de siempre de cada sistema; los que abren se
 * identifican con un pedido corto. Sin contraseñas ni claves: sólo se reconoce QUÉ es. Todo sale de este equipo hacia la LAN; el servidor no escanea nada.
 *   - Moonraker (Klipper, Snapmaker U1): 7125, `GET /server/info` con `klippy_state`.
 *   - OctoPrint: 80 o 5000, la página de entrada dice «OctoPrint» (la API pide clave, por eso no se la usa).
 *   - Creality: 9999 abierto (el websocket local de Creality Print); si responde `/info` por el 80, se le toma el modelo.
 *   - FlashForge: 8898, `POST /detail` sin datos de acceso contesta un JSON con `code` (1 o -2), que es lo que contesta sólo ella.
 * SIN CONFIRMAR con equipos reales; un equipo con otros puertos no aparece (se carga a mano, como siempre).
 */
const TCP_TIMEOUT_MS = 700;
const HTTP_TIMEOUT_MS = 2_500;
const CONCURRENCY = 120;


/** @returns {Promise<boolean>} */
function open(host, port) {
    return new Promise((resolve) => {
        const s = connect({ host, port, timeout: TCP_TIMEOUT_MS });
        const done = (ok) => { s.destroy(); resolve(ok); };
        s.once('connect', () => done(true));
        s.once('timeout', () => done(false));
        s.once('error', () => done(false));
    });
}

async function fetchText(url, init = {}) {
    try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
        return { status: res.status, text: (await res.text()).slice(0, 8192) };
    } catch {
        return null;
    }
}

/** Direcciones a revisar: la red /24 de cada interfaz privada (o la propia máscara si es más chica), sin la de esta computadora. */
export function localHosts() {
    const out = new Set();
    for (const list of Object.values(networkInterfaces())) {
        for (const a of list ?? []) {
            if (a.family !== 'IPv4' || a.internal) continue;
            const p = a.address.split('.').map(Number);
            const private_ = p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
            if (!private_) continue;
            for (let i = 1; i <= 254; i++) {
                const ip = `${p[0]}.${p[1]}.${p[2]}.${i}`;
                if (ip !== a.address) out.add(ip);
            }
        }
    }

    return [...out];
}

/** Qué sistema se espera en cada puerto (la forma de reconocerlo es propia de cada uno). */
const KINDS = { 7125: 'moonraker', 80: 'web', 5000: 'web', 9999: 'creality', 8898: 'flashforge' };

async function identify(host, openPorts, kinds) {
    const found = [];
    const at = (kind) => openPorts.filter((p) => kinds[p] === kind);
    const show = (port, def) => (port === def ? host : `${host}:${port}`);

    for (const port of at('moonraker')) {
        const r = await fetchText(`http://${host}:${port}/server/info`);
        if (r && r.status === 200 && r.text.includes('klippy_state')) found.push({ driver: 'moonraker', lan_ip: show(port, 7125), label: 'Klipper o Moonraker' });
    }
    for (const port of at('web')) {
        const r = await fetchText(`http://${host}:${port}/`);
        if (r && /octoprint/i.test(r.text)) {
            found.push({ driver: 'octoprint', lan_ip: show(port, 80), label: 'OctoPrint' });
            break;
        }
    }
    for (const port of at('creality')) {
        let model = '';
        const web = at('web')[0];
        if (web) {
            const r = await fetchText(`http://${host}:${web}/info`);
            try { model = String(JSON.parse(r?.text ?? '{}').model ?? ''); } catch { /* sin modelo */ }
        }
        found.push({ driver: 'creality', lan_ip: show(port, 9999), label: `Creality${model ? ` ${model}` : ''}` });
    }
    for (const port of at('flashforge')) {
        const r = await fetchText(`http://${host}:${port}/detail`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        try {
            const j = JSON.parse(r?.text ?? '');
            if (j && typeof j === 'object' && 'code' in j) found.push({ driver: 'flashforge', lan_ip: show(port, 8898), label: 'FlashForge' });
        } catch { /* no es una FlashForge */ }
    }

    return found;
}

/**
 * @param {{ hosts?: string[], kinds?: Record<number,string> }} [opts] `hosts` y `kinds` (puerto y sistema) sólo para pruebas
 * @returns {Promise<{ printers: Array<{driver: string, lan_ip: string, label: string}>, scanned: number }>}
 */
export async function discoverPrinters(opts = {}) {
    const hosts = opts.hosts ?? localHosts();
    const kinds = opts.kinds ?? KINDS;
    const ports = Object.keys(kinds).map(Number);
    const printers = [];
    let next = 0;
    const worker = async () => {
        while (next < hosts.length) {
            const host = hosts[next++];
            const checks = await Promise.all(ports.map(async (p) => ((await open(host, p)) ? p : null)));
            const openPorts = checks.filter((p) => p !== null);
            if (openPorts.length) printers.push(...(await identify(host, openPorts, kinds)));
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(1, hosts.length)) }, worker));
    printers.sort((a, b) => a.lan_ip.localeCompare(b.lan_ip, undefined, { numeric: true }));

    return { printers, scanned: hosts.length };
}
