import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from './paths.js';

/**
 * Log por impresora, un archivo por día, que se queda en esta computadora (no se sube solo): sirve para
 * reconstruir qué pasó cuando alguien dice que una impresora falló. Lo pide el taller desde la ficha de la
 * impresora ("Ver log") y el agente manda sólo el día elegido.
 *
 *   <config>/printer-logs/<id de la impresora>/2026-12-28.log
 *
 * Cada línea tiene el mismo formato que el log del servicio. Se guarda lo que el log del servicio ya dice de
 * esa impresora (las líneas que nombran «su nombre») más lo que se anota con `writePrinterLog`. Se borran
 * los días con más de KEEP_DAYS, y cada día se corta en MAX_DAY_BYTES. Nunca van claves ni códigos de acceso.
 */
export const KEEP_DAYS = 14;
export const MAX_DAY_BYTES = 2 * 1024 * 1024;

const DIR = join(CONFIG_DIR, 'printer-logs');
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** nombre => id de las impresoras asignadas a este puente. */
let names = new Map();

export function registerPrinters(list) {
    names = new Map(list.filter((p) => p?.name).map((p) => [`«${p.name}»`, p.id]));
}

function fileFor(id, day) {
    return join(DIR, String(id), `${day}.log`);
}

function append(id, line, day) {
    try {
        const file = fileFor(id, day);
        mkdirSync(join(DIR, String(id)), { recursive: true });
        // Un día que se pasa del tope deja de crecer: lo anterior vale más que seguir llenando el disco.
        if (existsSync(file) && statSync(file).size > MAX_DAY_BYTES) return;
        appendFileSync(file, line + '\n');
    } catch {
        // Sin carpeta o sin permiso no hay log de impresora; el log del servicio sigue andando.
    }
}

/** Gancho del log del servicio: si la línea nombra una impresora asignada, también va a su archivo. */
export function mirrorLine(line) {
    if (names.size === 0) return;
    for (const [tag, id] of names) {
        if (line.includes(tag)) append(id, line, line.slice(0, 10));
    }
}

/** Anota una línea sólo en el log de esa impresora (por ejemplo, un comando que falló). */
export function writePrinterLog(id, level, message) {
    if (id == null) return;
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    append(id, `${day} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${level.padEnd(5)} ${message}`, day);
}

/** Días con log de esa impresora, del más nuevo al más viejo. */
export function listDays(id) {
    try {
        return readdirSync(join(DIR, String(id))).filter((f) => f.endsWith('.log') && DAY.test(f.slice(0, -4))).map((f) => f.slice(0, -4)).sort().reverse();
    } catch {
        return [];
    }
}

/** El log de un día de esa impresora. Lanza si el día o el id no son válidos. */
export function readPrinterDay(id, day) {
    if (!DAY.test(String(day)) || !/^\d+$/.test(String(id))) throw new Error('Día o impresora inválidos.');
    const file = fileFor(id, day);
    if (!existsSync(file)) throw new Error('No hay registro de esa impresora en ese día.');
    return readFileSync(file, 'utf8');
}

/** Borra los días con más de KEEP_DAYS, de todas las impresoras. */
export function pruneOld(now = new Date()) {
    const limit = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    try {
        for (const printer of readdirSync(DIR)) {
            for (const f of readdirSync(join(DIR, printer))) {
                if (DAY.test(f.slice(0, -4)) && f.slice(0, -4) < limit) rmSync(join(DIR, printer, f), { force: true });
            }
        }
    } catch {
        // Todavía no hay carpeta: no hay nada que borrar.
    }
}
