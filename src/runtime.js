import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * ¿Corre como ejecutable compilado (bun build --compile) o como `node bin/prisma-agent.js`?
 * Compilado, process.execPath ES el agente; con Node hay que pasarle el script.
 */
export const COMPILED = !/^(node|bun)(\.exe)?$/i.test(basename(process.execPath));

const SCRIPT = fileURLToPath(new URL('../bin/prisma-agent.js', import.meta.url));

const EXT = process.platform === 'win32' ? '.exe' : '';

/** Nombre del ejecutable (y del proceso). `LEGACY_BINARY` es el anterior: queda como acceso al nuevo. */
export const BINARY = `hexprint-agent${EXT}`;
export const LEGACY_BINARY = `prisma-agent${EXT}`;

/** El ejecutable a usar: corriendo todavía con el nombre anterior, el nuevo si ya está al lado (ver rename-binary.js). */
export function binaryPath(execPath = process.execPath) {
    if (basename(execPath).toLowerCase() !== LEGACY_BINARY) return execPath;
    const renamed = join(dirname(execPath), BINARY);
    return existsSync(renamed) ? renamed : execPath;
}

/** Comando para volver a lanzar el agente (launchd, carpeta Inicio de Windows, re-exec). */
export function selfCommand() {
    return COMPILED ? [binaryPath()] : [process.execPath, SCRIPT];
}
