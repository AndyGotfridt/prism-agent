import { execFileSync } from 'node:child_process';
import { platform } from 'node:os';
import en from './lang/en.json' with { type: 'json' };
import es from './lang/es.json' with { type: 'json' };
import { readPrefs, writePrefs } from './prefs.js';

/** Textos del agente: src/lang/<idioma>.json. Idioma: el elegido en esta computadora; si no, el del sistema (español o inglés). */
export const DICTIONARIES = { es, en };

let system = null;

function systemLanguage() {
    if (system) return system;
    let locale = process.env.LC_ALL || process.env.LANG || '';
    try {
        if (platform() === 'darwin') locale = execFileSync('defaults', ['read', '-g', 'AppleLanguages'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().replace(/[\s()"]/g, '');
        else if (platform() === 'win32') locale = Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
        // Sin poder preguntarle al sistema queda lo de las variables de entorno.
    }
    system = /^es/i.test(locale) ? 'es' : 'en';
    return system;
}

export function language() {
    const chosen = readPrefs().lang;
    return chosen in DICTIONARIES ? chosen : systemLanguage();
}

export function t(key, params = {}) {
    const text = DICTIONARIES[language()][key] ?? DICTIONARIES.es[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match);
}

const listeners = [];

/** Avisa cuando se cambia el idioma (el menú del ícono se rearma). */
export function onLanguageChange(fn) {
    listeners.push(fn);
}

/** Guarda el idioma elegido en las pantallas locales; ignora cualquier valor que no sea un idioma del diccionario. */
export function setLanguage(lang) {
    if (!(lang in DICTIONARIES)) return false;
    writePrefs({ lang });
    for (const fn of listeners) fn();
    return true;
}
