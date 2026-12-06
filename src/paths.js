import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, symlinkSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { profiled } from './profile.js';

/**
 * Carpeta de configuración: ~/.config/hexprint-agent (con perfil: hexprint-agent-<perfil>). Hasta la 1.1.x era
 * ~/.config/prisma-agent: se mueve entera al arrancar y en el lugar viejo queda un acceso, para que los lanzadores
 * ya escritos, el instalador y una vuelta a una versión anterior sigan encontrando la sesión.
 *
 * @returns {string} la carpeta a usar (la anterior si no se pudo mover).
 */
export function migrateConfigDir(base = join(homedir(), '.config'), windows = platform() === 'win32') {
    const legacy = join(base, profiled('prisma-agent'));
    const next = join(base, profiled('hexprint-agent'));

    try {
        const isRealDir = existsSync(legacy) && !lstatSync(legacy).isSymbolicLink();
        if (!isRealDir) return next;

        if (existsSync(next)) {
            // Con datos en las dos no se mezcla nada: manda la nueva.
            if (readdirSync(next).length > 0) return next;
            rmdirSync(next);
        }

        mkdirSync(dirname(next), { recursive: true });
        renameSync(legacy, next);
    } catch {
        return existsSync(next) ? next : legacy; // se reintenta en el próximo arranque
    }

    try {
        symlinkSync(next, legacy, windows ? 'junction' : 'dir');
    } catch {
        // Sin el acceso igual anda: el agente ya usa la carpeta nueva.
    }

    return next;
}

export const CONFIG_DIR = migrateConfigDir();
