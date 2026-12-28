import { isIP } from 'node:net';
import { isPrivateIp } from '../plugs.js';

/**
 * Pedir la clave de API a OctoPrint con el plugin Application Keys (viene instalado desde OctoPrint 1.3.10): evita copiar la clave a mano.
 * Según la documentación del plugin: `POST /plugin/appkeys/request` con `{ app }` devuelve un `app_token`; la persona tiene que aceptar el pedido en la
 * pantalla de OctoPrint; mientras tanto `GET /plugin/appkeys/request/<token>` responde 202, al aceptar 200 con `api_key`, y 404 si lo rechazó o venció.
 * Sin probar contra un OctoPrint real (sólo contra la impresora de mentira): si el plugin no está, se avisa y se pega la clave a mano.
 *
 * @param {{ action?: string, lan_ip?: string, token?: string }} payload
 * @returns {Promise<{ state: 'pending' | 'approved' | 'denied', token?: string, api_key?: string }>}
 */
export async function octoprintAppKey(payload) {
    const lanIp = String(payload?.lan_ip ?? '').trim();
    const [host, port] = lanIp.split(':');
    if (!host || !isIP(host)) throw new Error('Escribí la IP de la impresora con números, por ejemplo 192.168.1.60');
    if (!isPrivateIp(host) && !['127.0.0.1', '::1'].includes(host)) throw new Error('Esa IP no es de tu red local');
    const base = `http://${host}:${port || 80}/plugin/appkeys/request`;

    const call = async (url, init) => {
        try {
            return await fetch(url, { ...init, signal: AbortSignal.timeout(6_000) });
        } catch {
            throw new Error('No se pudo conectar con OctoPrint (revisá la IP y que esté prendido)');
        }
    };

    if (payload.action === 'start') {
        const res = await call(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: 'HexPrint' }) });
        if (res.status === 404) throw new Error('Este OctoPrint no tiene el plugin Application Keys: pegá la clave a mano');
        if (!res.ok) throw new Error(`OctoPrint respondió ${res.status}`);
        const data = await res.json().catch(() => ({}));
        if (!data.app_token) throw new Error('OctoPrint no dio el pedido de clave: pegá la clave a mano');

        return { state: 'pending', token: String(data.app_token) };
    }

    const token = String(payload?.token ?? '');
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) throw new Error('El pedido de clave no es válido');
    const res = await call(`${base}/${token}`, { method: 'GET' });
    if (res.status === 202) return { state: 'pending', token };
    if (res.status === 404) return { state: 'denied' };
    if (!res.ok) throw new Error(`OctoPrint respondió ${res.status}`);
    const data = await res.json().catch(() => ({}));

    return data.api_key ? { state: 'approved', api_key: String(data.api_key) } : { state: 'pending', token };
}
