import { t } from './i18n.js';

/**
 * Avance de las impresiones (`prints` de GET /commands) para el ícono de la barra de menú: el
 * anillo, el bloque del menú y el aviso flotante en forma de píldora. Sólo decide qué mostrar;
 * lo dibuja el auxiliar (progress-ui.js). El aviso flotante sale sólo para lo que el usuario
 * tiene suscripto en la web (`notify`).
 */

const START_MS = 4_000;
const DONE_MS = 10_000;
/** El anillo verde queda este tiempo después de terminar. */
const DONE_RING_MS = 60_000;
/** Tarjetas que entran en el popup; el resto va en «y N más». */
const MAX_POPUP = 6;

const TONES = { running: 'yellow', paused: 'orange', error: 'red', done: 'green' };
const ICONS = { paused: 'pause.fill', error: 'exclamationmark', done: 'checkmark' };
const ACTIVE = ['running', 'paused', 'error'];

function duration(minutes) {
    const m = Math.max(1, Math.round(minutes));
    const h = Math.floor(m / 60);

    return h > 0 ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}

function subtitle(print) {
    if (print.status === 'done') return t('print.done', { printer: print.printer });
    if (print.status === 'paused') return t('print.paused', { printer: print.printer });
    if (print.status === 'error') return t('print.error', { printer: print.printer });

    return print.remaining_minutes > 0
        ? t('print.remaining', { printer: print.printer, time: duration(print.remaining_minutes) })
        : print.printer;
}

export class PrintStatus {
    constructor() {
        this.prints = [];
        this.memory = new Map(); // id → { status, title, doneAt }
        this.seeded = false; // lo que ya estaba al arrancar no dispara avisos
        this.card = null;
    }

    /** Sin sesión o sin conexión: no hay nada confiable que mostrar. */
    clear() {
        this.prints = [];
        this.card = null;
    }

    update(prints, now = Date.now()) {
        this.prints = (Array.isArray(prints) ? prints : []).map((raw) => {
            const before = this.memory.get(raw.id);
            const title = raw.title || before?.title || raw.printer;
            const print = { ...raw, title, percent: Math.max(0, Math.min(100, Math.round(raw.percent ?? 0))) };
            const changed = before?.status !== print.status;
            // Terminada desde antes de que miráramos: no se muestra el anillo.
            let doneAt = null;
            if (print.status === 'done') {
                doneAt = !changed ? before.doneAt : ACTIVE.includes(before?.status) ? now : null;
            }
            print.doneAt = doneAt;
            if (this.seeded && changed) this.announce(print, before?.status, now);
            this.memory.set(print.id, { status: print.status, title, doneAt });

            return print;
        });
        this.seeded = true;
    }

    announce(print, before, now) {
        const notify = print.notify ?? {};
        const wasActive = ACTIVE.includes(before);
        if (print.status === 'running') {
            // Se reanudó: el aviso fijo de esa impresora ya no corresponde.
            if (this.card?.printer === print.id) this.card = null;
            if (!wasActive && notify.start) this.show(print, now + START_MS, now);
        } else if (print.status === 'done' && wasActive && notify.finish) {
            this.show(print, now + DONE_MS, now);
        } else if ((print.status === 'paused' && notify.errors) || (print.status === 'error' && (notify.errors || notify.finish))) {
            this.show(print, null, now);
        }
    }

    show(print, until, now) {
        this.card = {
            id: `${print.id}:${print.status}:${now}`,
            printer: print.id,
            title: print.title,
            sub: subtitle(print),
            pct: print.percent,
            tone: TONES[print.status],
            icon: ICONS[print.status] ?? null,
            until,
        };
    }

    /** El aviso flotante vigente, o null. */
    pill(now = Date.now()) {
        return this.card && (this.card.until === null || this.card.until > now) ? this.card : null;
    }

    /** Lo que muestra el ícono: primero un problema, si no la que termina antes. */
    live(now = Date.now()) {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        const pick = active.find((p) => p.status === 'error')
            ?? active.find((p) => p.status === 'paused')
            ?? [...active].sort((a, b) => (a.remaining_minutes ?? Infinity) - (b.remaining_minutes ?? Infinity))[0]
            ?? this.prints.find((p) => p.doneAt !== null && now - p.doneAt < DONE_RING_MS);
        if (!pick) return null;
        // Con varias en curso el anillo es el avance de todas juntas (ver overall) y el número
        // al lado, cuántas son; con una sola, su propio avance.
        const pct = active.length > 1 ? PrintStatus.overall(active) : pick.percent;

        return {
            symbol: 'printer.fill',
            tone: TONES[pick.status],
            pct,
            label: active.length > 1 ? `${active.length} · ${pct}%` : pick.status === 'done' ? '' : `${pick.percent}%`,
        };
    }

    /**
     * Avance de varias impresiones juntas: lo hecho sobre lo total, ponderado por duración (una de
     * 10 h recién empezada pesa más que una de 20 min casi lista). La duración de cada una sale de
     * `percent` y `remaining_minutes`; si a alguna le falta el tiempo, se le da la duración
     * promedio de las demás (o todas pesan igual si a ninguna le llega).
     */
    static overall(prints) {
        if (prints.length === 0) return 0;
        const totals = prints.map((p) => {
            const rest = p.remaining_minutes;
            if (!(rest > 0) || p.percent >= 100) return null;

            return rest / (1 - p.percent / 100);
        });
        const known = totals.filter((n) => n !== null);
        const fallback = known.length > 0 ? known.reduce((a, b) => a + b, 0) / known.length : 1;
        let done = 0;
        let sum = 0;
        prints.forEach((p, i) => {
            const total = totals[i] ?? fallback;
            done += total * (p.percent / 100);
            sum += total;
        });

        return Math.max(0, Math.min(100, Math.round((done / sum) * 100)));
    }

    /**
     * Contenido del popup del click izquierdo sobre el ícono: el avance total y una tarjeta por
     * impresión en curso (siempre hay popup: sin impresiones muestra el aviso de vacío).
     */
    popup() {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        const sorted = [...active].sort((a, b) => (a.remaining_minutes ?? Infinity) - (b.remaining_minutes ?? Infinity));
        const worst = active.find((p) => p.status === 'error') ?? active.find((p) => p.status === 'paused') ?? active[0];

        return {
            title: active.length > 0 ? t('print.menu_title') : t('print.none'),
            sub: active.length > 1 ? t('print.total', { count: active.length, pct: PrintStatus.overall(active) }) : active.length === 1 ? subtitle(active[0]) : t('print.none_hint'),
            pct: active.length > 0 ? PrintStatus.overall(active) : 0,
            tone: worst ? TONES[worst.status] : 'gray',
            items: sorted.slice(0, MAX_POPUP).map((p) => ({ id: p.id, title: p.title, sub: subtitle(p), pct: p.percent, tone: TONES[p.status], icon: ICONS[p.status] ?? null })),
            more: Math.max(0, sorted.length - MAX_POPUP),
            moreLabel: sorted.length > MAX_POPUP ? t('print.more', { count: sorted.length - MAX_POPUP }) : '',
            monitor: t('print.open_monitor'),
            settings: t('tray.settings'),
        };
    }

    /** Bloque «Imprimiendo ahora» del menú (vacío si no hay nada en curso). */
    menu() {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        if (active.length === 0) return [];

        return [
            { label: t('print.menu_title'), disabled: true },
            ...active.map((p) => ({ id: `print:${p.id}`, label: `${p.percent}% · ${p.title} · ${subtitle(p)}`, icon: p.status === 'running' ? 'printer' : 'pause' })),
        ];
    }

    url(id) {
        return this.prints.find((p) => String(p.id) === String(id))?.url ?? null;
    }
}
