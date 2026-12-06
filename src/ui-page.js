import { readFileSync } from 'node:fs';
import { DICTIONARIES, language } from './i18n.js';
import EMBEDDED from './ui-embedded.js';

/**
 * Pantallas locales (src/ui/): cada `<nombre>.html` referencia sus .css, .js y .svg como archivos normales, y acá se
 * meten adentro para servir una sola respuesta. Desde el código se leen del disco en cada pedido (editar y recargar);
 * en el ejecutable vienen embebidos (build.sh).
 */
const read = (file) => (EMBEDDED ? EMBEDDED[file] : readFileSync(new URL(`./ui/${file}`, import.meta.url), 'utf8'));

const svgUri = (file) => `data:image/svg+xml,${encodeURIComponent(read(file).trim())}`;

const escapeHtml = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Selector ES / EN de la cabecera: guarda la elección y recarga. */
const LANG_SCRIPT = `document.querySelectorAll('[data-lang]').forEach(function(b){b.className=b.dataset.lang===document.documentElement.lang?'on':'';
b.onclick=function(){fetch('api/lang',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lang:b.dataset.lang})}).then(function(){location.reload()})}});`;

export function page(name) {
    const lang = language();
    const words = DICTIONARIES[lang];

    return read(`${name}.html`)
        .replace(/\{\{([\w.]+)\}\}/g, (_, key) => (key === 'lang' ? lang : escapeHtml(words[key] ?? key)))
        .replace(/<link rel="stylesheet" href="([\w-]+\.css)">/g, (_, file) => `<style>\n${read(file)}</style>`)
        .replace(/<script src="([\w-]+\.js)"><\/script>/g, (_, file) => `<script>var T=${JSON.stringify(words).replace(/</g, '\\u003c')};\n${LANG_SCRIPT}\n${read(file)}</script>`)
        .replace(/(href|src)="([\w-]+\.svg)"/g, (_, attr, file) => `${attr}="${svgUri(file)}"`);
}
