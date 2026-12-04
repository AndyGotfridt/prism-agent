import { chmodSync, copyFileSync, existsSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { BINARY, COMPILED, LEGACY_BINARY } from './runtime.js';

/**
 * Paso de `prisma-agent` a `hexprint-agent` en una computadora ya instalada. El auto-actualizador deja la versión nueva
 * con el nombre que tenía el ejecutable, así que se renombra al arrancar: copia con el nombre nuevo y deja el anterior
 * como acceso (enlace; en Windows un .cmd), porque el servicio y los lanzadores ya escritos todavía lo usan.
 * Carpetas, sesión, llavero y nombre del servicio no cambian.
 *
 * @returns {boolean} true si hay que reescribir el lanzador del servicio para que apunte al nombre nuevo.
 */
export function renameBinary({ execPath = process.execPath, compiled = COMPILED, profile = null, windows = process.platform === 'win32' } = {}) {
    if (!compiled) return false;

    const dir = dirname(execPath);
    const renamed = join(dir, BINARY);
    const legacy = join(dir, LEGACY_BINARY);

    if (basename(execPath).toLowerCase() !== LEGACY_BINARY) {
        // Windows no deja borrar un .exe en uso: el anterior se saca en el primer arranque con el nombre nuevo.
        if (windows && basename(execPath).toLowerCase() === BINARY && existsSync(legacy)) {
            rmSync(legacy, { force: true });
            writeFileSync(join(dir, 'prisma-agent.cmd'), `@"%~dp0${BINARY}" %*\r\n`);
        }
        return false;
    }

    if (!existsSync(renamed) || realpathSync(execPath) !== realpathSync(renamed)) {
        const tmp = `${renamed}.tmp`;
        copyFileSync(execPath, tmp);
        if (!windows) chmodSync(tmp, 0o755);
        renameSync(tmp, renamed);
    }

    if (!windows) {
        const link = `${legacy}.link`;
        rmSync(link, { force: true });
        symlinkSync(BINARY, link);
        renameSync(link, legacy); // reemplaza de una sola vez: nunca queda sin ejecutable
        // Con perfil, el comando es un lanzador aparte en ~/.prisma-agent/bin.
        const wrapper = join(homedir(), '.prisma-agent', 'bin', `prisma-agent-${profile}`);
        const alias = join(dirname(wrapper), `hexprint-agent-${profile}`);
        if (profile && existsSync(wrapper) && !existsSync(alias)) symlinkSync(basename(wrapper), alias);
    }

    return true;
}
