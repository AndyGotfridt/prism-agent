import { isIP } from 'node:net';
import { isPrivateIp } from '../plugs.js';
import { createDriver } from './index.js';

/**
 * `driver.probe`: probar la conexión con una impresora de otra marca SIN guardarla (el botón «Probar conexión» de la ficha). Usa lo escrito en los
 * campos, nunca nada guardado. Se acepta una IP de la red local o de esta misma computadora (para las impresoras de mentira); una pública se rechaza.
 * Si falla, el mensaje del driver (ya en castellano) viaja como error del comando.
 *
 * @param {{ driver?: string, lan_ip?: string, options?: object }} payload
 */
export async function probeDriver(payload) {
    const driver = String(payload?.driver ?? '');
    const lanIp = String(payload?.lan_ip ?? '').trim();
    const host = lanIp.split(':')[0];

    if (!['octoprint', 'moonraker', 'flashforge', 'creality'].includes(driver)) throw new Error('Este agente todavía no sabe hablar con esa marca: actualizalo');
    if (!host || !isIP(host)) throw new Error('Escribí la IP de la impresora con números, por ejemplo 192.168.1.60');
    if (!isPrivateIp(host) && !['127.0.0.1', '::1'].includes(host)) throw new Error('Esa IP no es de tu red local');

    const instance = createDriver({ driver, lan_ip: lanIp, options: payload.options ?? {} });
    if (!instance) throw new Error('Este agente todavía no sabe hablar con esa marca: actualizalo');

    try {
        return await instance.probe();
    } finally {
        instance.stop?.();
    }
}
