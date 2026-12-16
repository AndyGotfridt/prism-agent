import { language, t } from './i18n.js';
import { formatMb } from './format.js';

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

const TONES = { running: 'yellow', paused: 'orange', error: 'red', done: 'green', cancelled: 'gray' };
const ICONS = { paused: 'pause.fill', error: 'exclamationmark', done: 'checkmark', cancelled: 'xmark' };
const ACTIVE = ['running', 'paused', 'error'];
/** Una subida terminada deja su aviso este tiempo. */
const UPLOAD_DONE_MS = 6_000;
/** Si la subida no avisa que terminó (se cayó algo), se descarta sola pasado este tiempo. */
const UPLOAD_STALE_MS = 10 * 60_000;

function duration(minutes) {
    const m = Math.max(1, Math.round(minutes));
    const h = Math.floor(m / 60);

    return h > 0 ? `${h} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}

/** Hora (y día, si no es hoy) en que termina algo que tiene `minutes` por delante. */
export function finishTime(minutes, now = Date.now()) {
    const end = new Date(now + Math.max(1, Math.round(minutes)) * 60_000);
    const es = language() === 'es';
    const time = end.toLocaleTimeString(es ? 'es-AR' : 'en-US', { hour: '2-digit', minute: '2-digit', hour12: !es });
    const dayOf = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((dayOf(end) - dayOf(new Date(now))) / 86_400_000);
    if (days <= 0) return time;
    if (days === 1) return `${t('print.tomorrow')} ${time}`;

    return `${end.toLocaleDateString(es ? 'es-AR' : 'en-US', { weekday: 'short' })} ${time}`;
}

function subtitle(print, now = Date.now()) {
    if (print.status === 'done') return t('print.done', { printer: print.printer });
    if (print.status === 'paused') return t('print.paused', { printer: print.printer });
    if (print.status === 'cancelled') return t('print.cancelled', { printer: print.printer });
    if (print.status === 'error') return print.reason ? `${print.printer} · ${print.reason}` : t('print.error', { printer: print.printer });

    // Lo que hace la impresora ahora (calibrando, calentando, cambiando filamento…) pesa más que el tiempo que falta.
    if (print.stage) return `${print.printer} · ${print.stage}`;

    return print.remaining_minutes > 0
        ? t('print.remaining_eta', { printer: print.printer, time: duration(print.remaining_minutes), eta: finishTime(print.remaining_minutes, now) })
        : print.printer;
}

export class PrintStatus {
    constructor() {
        this.prints = [];
        this.memory = new Map(); // id → { status, title, doneAt }
        this.seeded = false; // lo que ya estaba al arrancar no dispara avisos
        this.card = null;
        this.notice = null; // aviso corto suelto (ej. «Estás al día»): manda sobre lo demás hasta que vence
        this.thumbs = {}; // thumb_key → ruta local de la foto (la baja run.js)
        this.sends = []; // envíos a impresora en curso (`sends` de GET /commands): del botón Imprimir hasta que arranca
        this.uploads = new Map(); // nombre → { name, phase, pct, queued, status, at, doneAt }
    }

    /** Sin sesión o sin conexión: no hay nada confiable que mostrar. */
    clear() {
        this.prints = [];
        this.sends = [];
        this.card = null;
    }

    update(prints, now = Date.now()) {
        this.prints = (Array.isArray(prints) ? prints : []).flatMap((raw) => {
            const before = this.memory.get(raw.id);
            // El título de antes sólo sirve para el aviso de fin (el servidor ya no tiene la impresión); en una impresión en
            // curso nunca se reutiliza: sería el de OTRA (la anterior de esa impresora) con el avance de ésta.
            const ended = ['done', 'cancelled'].includes(raw.status) || (raw.status === 'error' && !raw.title);
            const title = raw.title || (ended ? before?.title : null) || raw.printer;
            // Cancelada a propósito (el servidor la marca): no es una falla, tiene su propio aviso y no cuenta como problema.
            const print = { ...raw, status: raw.cancelled && raw.status === 'error' ? 'cancelled' : raw.status, title, percent: Math.max(0, Math.min(100, Math.round(raw.percent ?? 0))) };
            const changed = before?.status !== print.status;
            // Terminada desde antes de que miráramos: no se muestra el anillo.
            let doneAt = null;
            if (print.status === 'done') {
                doneAt = !changed ? before.doneAt : ACTIVE.includes(before?.status) ? now : null;
            }
            print.doneAt = doneAt;
            if (this.seeded && changed) this.announce(print, before?.status, now);
            // Un error ya visto (tocaron o cerraron el aviso) no sigue marcando el ícono mientras la impresora no cambie de estado.
            const acked = !changed && before?.acked === true && print.status === 'error';
            this.memory.set(print.id, { status: print.status, title, doneAt, acked });

            return acked ? [] : [print];
        });
        this.seeded = true;
    }

    /** Envíos a impresora en curso. Un envío que ya no está en la lista terminó (o falló: eso lo avisa la web). */
    updateSends(sends) {
        this.sends = (Array.isArray(sends) ? sends : []).map((s) => ({
            id: s.id,
            title: String(s.title ?? s.printer ?? ''),
            printer: String(s.printer ?? ''),
            label: String(s.label ?? ''),
            pct: Number.isFinite(s.percent) ? Math.max(0, Math.min(100, Math.round(s.percent))) : null,
            sent: Number(s.bytes_sent) || 0,
            total: Number(s.bytes_total) || 0,
            stalled: s.stalled === true,
            url: s.url ?? null,
        }));
    }

    /** Texto de una tarjeta de envío: impresora, etapa y, si ya sube, cuánto va. */
    static sendSub(s) {
        const bytes = s.total > 0 ? ` · ${formatMb(s.sent)} / ${formatMb(s.total)}` : '';
        const label = s.stalled ? t('send.stalled') : s.label;

        return [s.printer, label].filter(Boolean).join(' · ') + (s.stalled ? '' : bytes);
    }

    /** El error de esa impresora ya se vio: el ícono vuelve a lo normal hasta que cambie de estado. */
    acknowledge(id) {
        const m = this.memory.get(id);
        if (!m || m.status !== 'error') return false;
        m.acked = true;
        this.prints = this.prints.filter((p) => String(p.id) !== String(id));
        if (this.card?.printer === id) this.card = null;

        return true;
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
        } else if (print.status === 'cancelled' && wasActive && (notify.errors || notify.finish)) {
            this.show(print, now + DONE_MS, now);
        } else if ((print.status === 'paused' && notify.errors) || (print.status === 'error' && (notify.errors || notify.finish))) {
            this.show(print, null, now);
        }
    }

    /** Aviso corto suelto como píldora (lo que antes salía en la ventanita vieja). `tone`: info | success | error. */
    showNotice(title, text, tone = 'info', now = Date.now()) {
        const t = { success: ['green', 'checkmark', 'checkmark.circle.fill'], error: ['red', 'exclamationmark', 'exclamationmark.triangle.fill'] }[tone] ?? ['blue', 'info', 'info.circle.fill'];
        const ms = tone === 'error' ? 10_000 : 6_000;
        this.notice = { id: `notice:${now}`, printer: null, symbol: t[2], action: 'none', title, sub: text, pct: 100, tone: t[0], icon: t[1], until: now + ms };

        return ms;
    }

    /** Aviso de «hay una versión nueva»: una píldora que, al tocarla, actualiza (acción `update`). */
    showUpdateAvailable(version, now = Date.now()) {
        this.card = {
            id: `update:${version}`,
            printer: null,
            symbol: 'arrow.down.circle',
            action: 'update',
            title: t('update.card_available'),
            sub: t('update.card_available_sub', { v: version }),
            pct: 0,
            tone: 'blue',
            icon: 'arrow.down',
            until: now + 10 * 60_000,
        };
    }

    show(print, until, now) {
        this.card = {
            id: `${print.id}:${print.status}:${now}`,
            printer: print.id,
            symbol: 'printer.fill',
            title: print.title,
            sub: subtitle(print, now),
            pct: print.percent,
            tone: TONES[print.status],
            icon: ICONS[print.status] ?? null,
            until,
        };
    }

    // --- Subidas de archivos (Subir un archivo / carpeta del slicer): se muestran igual que una impresión ---------

    /**
     * Una subida en curso. `phase`: `hash` (preparando, sin porcentaje), `send` (subiendo, con `pct`) o `verify` (ya subido,
     * el servidor lo analiza). `queued` = cuántas más esperan.
     */
    uploadProgress(name, { phase = 'send', pct = null, queued = 0, title = null, text = null, symbol = null, icon = null, action = null } = {}, now = Date.now()) {
        const before = this.uploads.get(name);
        this.uploads.set(name, { name, phase, pct: pct === null ? null : Math.max(0, Math.min(100, Math.round(pct))), queued, title, text, symbol, icon, action, status: 'running', at: before?.at ?? now, touched: now, doneAt: null });
    }

    /** Terminó (con `ok`, queda un aviso verde unos segundos) o se descartó (sin `ok`, ya hay otro aviso: ej. un error). */
    uploadEnd(name, ok = false, now = Date.now(), { title = null, text = null } = {}) {
        const upload = this.uploads.get(name);
        if (!upload) return;
        if (ok) this.uploads.set(name, { ...upload, status: 'done', pct: 100, doneAt: now, title: title ?? upload.title, text: text ?? upload.text });
        else this.uploads.delete(name);
    }

    /** Subidas vigentes (en curso, o terminadas hace poco). Descarta lo viejo. */
    liveUploads(now = Date.now()) {
        for (const [name, u] of this.uploads) {
            if (u.status === 'done' ? now - u.doneAt > UPLOAD_DONE_MS : now - u.touched > UPLOAD_STALE_MS) this.uploads.delete(name);
        }

        return [...this.uploads.values()].sort((a, b) => a.at - b.at);
    }

    uploadsRunning(now = Date.now()) {
        return this.liveUploads(now).filter((u) => u.status === 'running');
    }

    /** Lo que se lee como título de una subida: su nombre, o el de lo que sea (Drive pone el suyo). */
    static uploadName(u) {
        return u.title ?? u.name;
    }

    /** Tarjetas con título, texto, ícono y toque propios (Drive, actualización del agente), no una subida de archivo. */
    static isGeneric(u) {
        return u.phase === 'drive' || u.phase === 'update';
    }

    static uploadSub(u) {
        if (PrintStatus.isGeneric(u)) return u.text ?? '';

        return u.phase === 'hash' ? t('upload.preparing') : u.phase === 'verify' ? t('upload.verifying') : t('upload.sending');
    }

    /** El aviso flotante de la subida: la que está en curso (con las que esperan) o, un rato, la que terminó. */
    uploadCard(now) {
        const list = this.liveUploads(now);
        const running = list.filter((u) => u.status === 'running');
        const u = running[0] ?? list.filter((x) => x.status === 'done').pop();
        if (!u) return null;
        const more = running.length > 1 ? ` · ${t('upload.more', { count: running.length - 1 })}` : '';
        const done = u.status === 'done';

        return {
            id: `upload:${u.name}`,
            printer: null,
            symbol: u.symbol ?? (u.phase === 'verify' && !done ? 'doc.text.magnifyingglass' : 'icloud.and.arrow.up'),
            action: u.action ?? 'open_inbox',
            title: PrintStatus.isGeneric(u) ? (u.title ?? t('drive.card_title')) : done ? t('upload.done') : u.phase === 'verify' ? t('upload.title_verifying') : u.phase === 'hash' ? t('upload.title_preparing') : t('upload.title'),
            sub: PrintStatus.isGeneric(u) ? (u.text ?? '') : `${u.name}${more}`,
            pct: u.pct ?? 0,
            tone: done ? 'green' : 'blue',
            icon: done ? 'checkmark' : u.icon && u.pct === null ? u.icon : u.phase === 'verify' ? 'magnifyingglass' : u.pct === null ? 'arrow.up' : null,
            until: done ? u.doneAt + UPLOAD_DONE_MS : null,
        };
    }

    /** El aviso flotante vigente (el de una impresión manda sobre el de una subida), o null. */
    pill(now = Date.now()) {
        if (this.notice && this.notice.until > now) return this.notice;
        if (this.card && (this.card.until === null || this.card.until > now)) return this.card;

        return this.uploadCard(now);
    }

    /** Lo que muestra el ícono: primero un problema, si no la que termina antes. */
    live(now = Date.now()) {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        if (active.length === 0 && this.sends.length > 0) {
            const known = this.sends.filter((s) => s.pct !== null);
            const pct = known.length > 0 ? Math.round(known.reduce((n, s) => n + s.pct, 0) / known.length) : 0;

            return { symbol: 'printer.fill', tone: 'blue', pct, label: known.length > 0 ? `${pct}%` : '' };
        }
        if (active.length === 0) {
            const uploads = this.uploadsRunning(now);
            if (uploads.length > 0) {
                const pct = Math.round(uploads.reduce((n, u) => n + (u.pct ?? 0), 0) / uploads.length);
                const indeterminate = uploads.every((u) => u.pct === null || u.phase === 'verify');

                const verifying = uploads.every((u) => u.phase === 'verify');
                const own = uploads.length === 1 ? uploads[0].symbol : null;

                return { symbol: own ?? (verifying ? 'doc.text.magnifyingglass' : 'icloud.and.arrow.up'), tone: 'blue', pct: indeterminate ? 0 : pct, label: indeterminate ? '' : uploads.length > 1 ? `${uploads.length} · ${pct}%` : `${pct}%` };
            }
        }
        const pick = active.find((p) => p.status === 'error')
            ?? active.find((p) => p.status === 'paused')
            ?? [...active].sort((a, b) => (a.remaining_minutes ?? Infinity) - (b.remaining_minutes ?? Infinity))[0]
            ?? this.prints.find((p) => p.doneAt !== null && now - p.doneAt < DONE_RING_MS);
        if (!pick) return null;
        // Con varias en curso el anillo es el avance de todas juntas (ver overall) y el número
        // al lado, cuántas son; con una sola, su propio avance. Un problema no tiene avance que mostrar.
        const pct = active.length > 1 ? PrintStatus.overall(active) : pick.percent;
        const label = active.length > 1 ? `${active.length} · ${pct}%` : pick.status === 'done' || pick.status === 'error' ? '' : `${pick.percent}%`;

        return {
            symbol: pick.status === 'error' ? 'exclamationmark.triangle.fill' : pick.status === 'paused' ? 'pause.fill' : 'printer.fill',
            tone: TONES[pick.status],
            pct,
            label,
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
     * Encabezado del popup según lo que haya: todo con problema, todo pausado, o en curso (con cuántas y cuándo terminan).
     * @returns {{ title: string, sub: string, pct: number, tone: string, icon: string|null }}
     */
    popupHeader(prints, uploads, now, sends = []) {
        if (prints.length === 0 && sends.length > 0) {
            const known = sends.filter((s) => s.pct !== null);
            const pct = known.length > 0 ? Math.round(known.reduce((n, s) => n + s.pct, 0) / known.length) : 0;

            return {
                title: t('send.menu_title'),
                sub: sends.length > 1 ? t('send.total', { count: sends.length }) : sends[0].title,
                pct,
                tone: 'blue',
                icon: known.length > 0 ? null : 'arrow.up',
            };
        }
        if (prints.length === 0 && uploads.length === 0) {
            return { title: t('print.none'), sub: t('print.none_hint'), pct: 0, tone: 'gray', icon: 'printer.fill' };
        }
        if (prints.length === 0) {
            const pct = Math.round(uploads.reduce((n, u) => n + (u.pct ?? 0), 0) / uploads.length);
            const sure = uploads.some((u) => u.pct !== null && u.phase !== 'verify');

            return {
                title: uploads.every((u) => u.phase === 'drive') ? t('drive.card_title') : uploads.length === 1 && uploads[0].phase === 'update' ? uploads[0].title : t('upload.menu_title'),
                sub: uploads.length > 1 ? t('upload.total', { count: uploads.length, pct }) : PrintStatus.isGeneric(uploads[0]) ? (uploads[0].text ?? '') : uploads[0].name,
                pct: sure ? pct : 0,
                tone: 'blue',
                icon: sure ? null : uploads.length === 1 && uploads[0].icon ? uploads[0].icon : 'arrow.up',
            };
        }
        const errors = prints.filter((p) => p.status === 'error');
        const paused = prints.filter((p) => p.status === 'paused');
        const worst = errors[0] ?? paused[0] ?? prints[0];
        const known = prints.filter((p) => p.remaining_minutes > 0);
        const eta = known.length > 0 ? finishTime(Math.max(...known.map((p) => p.remaining_minutes)), now) : null;
        const pct = PrintStatus.overall(prints);

        if (errors.length === prints.length) {
            return { title: t('print.menu_error'), sub: t('print.error_count', { count: errors.length }), pct, tone: 'red', icon: 'exclamationmark' };
        }
        if (paused.length + errors.length === prints.length) {
            return { title: t('print.menu_paused'), sub: t('print.paused_count', { count: paused.length }), pct, tone: TONES[worst.status], icon: 'pause.fill' };
        }
        let sub = prints.length > 1
            ? (eta ? t('print.total_eta', { count: prints.length, pct, eta }) : t('print.total', { count: prints.length, pct }))
            : (eta ? t('print.eta', { eta }) : t('print.single'));
        if (errors.length > 0) sub += ` · ${t('print.some_error', { count: errors.length })}`;

        return { title: t('print.menu_title'), sub, pct, tone: TONES[worst.status], icon: null };
    }

    /**
     * Contenido del popup del click izquierdo sobre el ícono: el avance total y una tarjeta por
     * impresión en curso (siempre hay popup: sin impresiones muestra el aviso de vacío). Con UNA sola
     * impresión la tarjeta lleva la foto de la placa en lugar del porcentaje (que ya está arriba); con
     * varias, cada una lleva su porcentaje porque van distintas. Debajo van las subidas de archivos.
     */
    popup(now = Date.now()) {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        const uploads = this.liveUploads(now).filter((u) => u.status === 'running');
        const sorted = [...active].sort((a, b) => (a.remaining_minutes ?? Infinity) - (b.remaining_minutes ?? Infinity));
        const single = active.length === 1;
        const sends = this.sends;
        const rows = [
            ...sends.map((s) => ({
                action: `send:${s.id}`,
                title: s.title,
                sub: PrintStatus.sendSub(s),
                pct: s.pct ?? 0,
                tone: s.stalled ? 'orange' : 'blue',
                icon: s.pct === null ? 'arrow.up' : null,
                thumb: null,
            })),
            ...sorted.map((p) => ({
                action: `print:${p.id}`,
                title: p.title,
                sub: subtitle(p, now),
                pct: p.percent,
                tone: TONES[p.status],
                icon: ICONS[p.status] ?? null,
                thumb: single ? (this.thumbs[p.thumb_key] ?? null) : null,
            })),
            ...uploads.map((u) => ({
                action: 'open_inbox',
                title: PrintStatus.uploadName(u),
                sub: PrintStatus.uploadSub(u),
                pct: u.pct ?? 0,
                tone: 'blue',
                icon: u.icon && u.pct === null ? u.icon : u.phase === 'verify' ? 'magnifyingglass' : u.pct === null ? 'arrow.up' : null,
                thumb: null,
            })),
        ];

        return {
            ...this.popupHeader(active, uploads, now, sends),
            items: rows.slice(0, MAX_POPUP),
            more: Math.max(0, rows.length - MAX_POPUP),
            moreLabel: rows.length > MAX_POPUP ? t('print.more', { count: rows.length - MAX_POPUP }) : '',
            monitor: t('print.open_monitor'),
            settings: t('tray.settings'),
        };
    }

    /** Bloque «Imprimiendo ahora» del menú (vacío si no hay nada en curso). */
    menu(now = Date.now()) {
        const active = this.prints.filter((p) => ACTIVE.includes(p.status));
        const uploads = this.uploadsRunning(now);

        return [
            ...(this.sends.length > 0
                ? [
                    { label: t('send.menu_title'), disabled: true },
                    ...this.sends.map((s) => ({ id: `send:${s.id}`, label: `${s.pct === null ? '' : `${s.pct}% · `}${s.title} · ${PrintStatus.sendSub(s)}`, icon: 'upload' })),
                ]
                : []),
            ...(active.length > 0
                ? [
                    { label: t('print.menu_title'), disabled: true },
                    ...active.map((p) => ({ id: `print:${p.id}`, label: `${p.percent}% · ${p.title} · ${subtitle(p, now)}`, icon: p.status === 'running' ? 'printer' : 'pause' })),
                ]
                : []),
            ...(uploads.length > 0
                ? [
                    { label: t('upload.menu_title'), disabled: true },
                    ...uploads.map((u) => ({ id: 'open_inbox', label: `${u.pct === null || u.phase === 'verify' ? '' : `${u.pct}% · `}${PrintStatus.uploadName(u)} · ${PrintStatus.uploadSub(u)}`, icon: 'upload' })),
                ]
                : []),
        ];
    }

    sendUrl(id) {
        return this.sends.find((s) => String(s.id) === String(id))?.url ?? null;
    }

    url(id) {
        return this.prints.find((p) => String(p.id) === String(id))?.url ?? null;
    }
}
