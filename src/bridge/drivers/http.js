/** GET JSON a una impresora de la LAN, con tope de tiempo. Los errores salen con un texto que se le puede mostrar a la persona. */
export class DriverError extends Error {
    constructor(message, { auth = false, status = null } = {}) {
        super(message);
        this.auth = auth;
        this.status = status;
    }
}

export async function getJson(url, { headers = {}, timeoutMs = 6_000 } = {}) {
    let res;
    try {
        res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        const why = err?.name === 'TimeoutError' ? 'no contestó a tiempo' : 'no se pudo conectar (revisá la IP y que esté prendida)';
        throw new DriverError(`La impresora ${why}`);
    }
    if (res.status === 401 || res.status === 403) throw new DriverError('La clave API no sirve o falta', { auth: true, status: res.status });
    if (res.status === 204) return null;
    const body = await res.text();
    if (!res.ok) throw new DriverError(`La impresora respondió ${res.status}`, { status: res.status });
    try {
        return JSON.parse(body);
    } catch {
        throw new DriverError('La impresora contestó algo que no es JSON: ¿es la IP de una impresora con este sistema?');
    }
}

export const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const round1 = (v) => (v === null ? null : Math.round(v * 10) / 10);

/** POST JSON a una impresora de la LAN (FlashForge responde siempre 200: el resultado va en `code`). */
export async function postJson(url, body, { headers = {}, timeoutMs = 6_000 } = {}) {
    let res;
    try {
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        const why = err?.name === 'TimeoutError' ? 'no contestó a tiempo' : 'no se pudo conectar (revisá la IP y que esté prendida)';
        throw new DriverError(`La impresora ${why}`);
    }
    if (!res.ok) throw new DriverError(`La impresora respondió ${res.status}`, { status: res.status });
    try {
        return JSON.parse(await res.text());
    } catch {
        throw new DriverError('La impresora contestó algo que no es JSON: ¿es la IP de una FlashForge?');
    }
}

/** Un pedido que no devuelve datos (pausar, cancelar…): sólo importa si la impresora lo aceptó. Los errores salen con un texto para mostrar. */
export async function sendCommand(url, { method = 'POST', body = null, headers = {}, timeoutMs = 8_000 } = {}) {
    let res;
    try {
        res = await fetch(url, {
            method,
            headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (err) {
        throw new DriverError(`La impresora ${err?.name === 'TimeoutError' ? 'no contestó a tiempo' : 'no se pudo conectar (revisá la IP y que esté prendida)'}`);
    }
    if (res.status === 401 || res.status === 403) throw new DriverError('La clave API no sirve o falta', { auth: true, status: res.status });
    if (res.status === 409) throw new DriverError('La impresora no puede hacerlo ahora (¿no está imprimiendo?)', { status: 409 });
    if (!res.ok) throw new DriverError(`La impresora respondió ${res.status}`, { status: res.status });
}

/** Baja una foto JPEG de la cámara de una impresora de la LAN. Rechaza algo que no sea JPEG o sea enorme. */
export async function getJpeg(url, { headers = {}, timeoutMs = 6_000 } = {}) {
    let res;
    try {
        res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        throw new DriverError(`La cámara ${err?.name === 'TimeoutError' ? 'no contestó a tiempo' : 'no se pudo conectar'}`);
    }
    if (res.status === 401 || res.status === 403) throw new DriverError('La cámara pide una clave que no tenemos', { auth: true, status: res.status });
    if (!res.ok) throw new DriverError(`La cámara respondió ${res.status}`, { status: res.status });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 || buf.length > 6_000_000 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new DriverError('La cámara no devolvió una foto JPEG');

    return buf;
}

/**
 * Direcciones posibles de la foto de una cámara, en orden de prueba. La que informa la impresora puede ser relativa (`/webcam/?action=snapshot`) o
 * apuntar a `localhost` (así la ve el propio equipo, y desde afuera sólo se llega por el proxy del puerto 80): se la lleva a la IP de la impresora.
 * Una URL de otro equipo se descarta (sólo se le habla a la impresora). El camino habitual va primero si lo informado era de `localhost`.
 */
export function cameraUrls(host, reported, fallbackPath) {
    const fallback = `http://${host}${fallbackPath}`;
    const out = [];
    if (reported && typeof reported === 'string') {
        try {
            const u = new URL(reported, `http://${host}`);
            const loopback = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
            if (loopback || u.hostname === host) {
                u.hostname = host;
                if (loopback) out.push(fallback);
                out.push(u.toString());
            }
        } catch {
            // se usa sólo el camino habitual
        }
    }
    out.push(fallback);

    return [...new Set(out)];
}

/** Prueba las direcciones en orden y se queda con la primera que devuelve una foto (`holder.camUrl`). */
export async function snapshotFrom(holder, urls, headers = {}) {
    if (holder.camUrl) return getJpeg(holder.camUrl, { headers });
    let last = null;
    for (const url of urls) {
        try {
            const jpeg = await getJpeg(url, { headers });
            holder.camUrl = url;

            return jpeg;
        } catch (err) {
            last = err;
        }
    }
    throw last ?? new DriverError('La cámara no devolvió una foto');
}

/**
 * Sube un archivo (G-code) a una impresora de la LAN como formulario multipart: `field` con el archivo y el resto de los `fields` como texto.
 * El archivo se lee del disco sin cargarlo entero en memoria. Tope de tiempo largo: un G-code de decenas de MB por Wi-Fi tarda.
 */
export async function uploadFile(url, { path, filename, fields = {}, headers = {}, timeoutMs = 10 * 60_000 } = {}) {
    const { openAsBlob } = await import('node:fs');
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    form.append('file', await openAsBlob(path), filename);
    let res;
    try {
        res = await fetch(url, { method: 'POST', headers: { Accept: 'application/json', ...headers }, body: form, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        throw new DriverError(`La impresora ${err?.name === 'TimeoutError' ? 'no terminó de recibir el archivo a tiempo' : 'no se pudo conectar (revisá la IP y que esté prendida)'}`);
    }
    if (res.status === 401 || res.status === 403) throw new DriverError('La clave API no sirve o falta', { auth: true, status: res.status });
    if (res.status === 409) throw new DriverError('La impresora no puede recibirlo ahora: ya está imprimiendo o no está lista', { status: 409 });
    if (res.status === 415) throw new DriverError('La impresora no aceptó el tipo de archivo (tiene que ser G-code)', { status: 415 });
    if (!res.ok) throw new DriverError(`La impresora respondió ${res.status}`, { status: res.status });
}
