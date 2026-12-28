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
