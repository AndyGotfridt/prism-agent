import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { platform, release } from 'node:os';
import { join } from 'node:path';
import { ensureDir } from './fs-util.js';
import { warn } from './log.js';
import { APP_TITLE } from './profile.js';
import { STATE_DIR } from './state.js';
import { LINUX_SCRIPT } from './linux-helper-script.js';
import { TRAY_ICON_ICO_BASE64 } from './tray-icon.js';

/**
 * La ventanita de Prisma Agent en el escritorio: progreso de la subida («Subiendo… 45%»,
 * «Analizando…»), avisos («Listo para revisar», errores, actualizaciones) y preguntas con
 * botones («Hay una versión nueva» → Actualizar / Más tarde). Sin dependencias: el agente
 * escribe el estado en `progress.json`, un proceso auxiliar lo lee cada 250 ms y lo dibuja, y
 * el click en un botón vuelve en `progress-response.json`.
 *
 * - Windows: PowerShell + WinForms (viene con Windows), abajo a la derecha, siempre arriba y
 *   sin robar el foco. Reemplaza al toast de WinRT, que depende de que Windows tenga
 *   habilitada la «app» de PowerShell y en varias PCs no aparecía.
 * - macOS: JavaScript for Automation (osascript + Cocoa), arriba a la derecha.
 *
 * Prioridades: un aviso se queda sus segundos aunque siga llegando progreso (el progreso
 * se guarda y se muestra al terminar el aviso); una pregunta pendiente vuelve a aparecer
 * cuando se oculta el progreso. El auxiliar se cierra solo cuando el estado lleva un minuto
 * sin cambiar (o si el agente murió) y se relanza con el próximo cambio.
 */

const STATE = join(STATE_DIR, 'progress.json');
const RESPONSE = join(STATE_DIR, 'progress-response.json');
const TRAY = join(STATE_DIR, 'tray.json');
const TRAY_ACTION = join(STATE_DIR, 'tray-action.json');
const HELPER_LOG = join(STATE_DIR, 'tray-helper.log');
const HELPER_LOG_MAX = 200_000;
const TRAY_HEARTBEAT_MS = 15_000;
const THROTTLE_MS = 150;

let helper = null;
let lastWrite = 0;
let pendingTimer = null;
let pendingState = null;
let messageUntil = 0;
let activePrompt = null; // { id, state, resolve, poll, timeout }
let messageAction = null; // { id, poll } del aviso con botón que se está mostrando
let tray = null; // { state, onAction, heartbeat, poll }
let spawnHelper = true;
const kindClosedHandlers = new Map(); // kind → () => void, cuando cierran con la ✕ una ventanita de ese tipo
let kindPoll = null;

/**
 * Otro proceso del agente ya tiene el auxiliar abierto (ej. `prisma-agent demo` con el
 * servicio corriendo): sólo se escribe el estado, sin lanzar otro auxiliar encima.
 */
export function useRunningHelper() {
    spawnHelper = false;
}

let linuxUi = null;

/**
 * Linux: el auxiliar necesita pantalla y Python 3 con GTK 3 (viene con Ubuntu, Mint y Fedora; en un servidor sin pantalla no hay
 * nada que mostrar y el agente sigue sólo con el log). Se averigua una vez.
 */
function linuxUiReady() {
    if (linuxUi !== null) return linuxUi;
    linuxUi = false;
    if (process.env.HEXPRINT_AGENT_BRIDGE_ONLY === '1' || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) return false;
    try {
        const probe = "import gi; gi.require_version('Gtk','3.0'); gi.require_version('Gdk','3.0'); from gi.repository import Gtk, Gdk, GdkPixbuf, Gio; import cairo";
        linuxUi = spawnSync('python3', ['-c', probe], { stdio: 'ignore', timeout: 10_000 }).status === 0;
    } catch {
        linuxUi = false;
    }
    if (!linuxUi) warn('Linux desktop UI unavailable: it needs python3 with GTK 3 (python3-gi, gir1.2-gtk-3.0) and a display');

    return linuxUi;
}

export const progressSupported = () => platform() === 'win32' || platform() === 'darwin' || (platform() === 'linux' && linuxUiReady());

/**
 * ¿El auxiliar de la bandeja está vivo? Si cayó (en alguna Mac macOS lo mata), un aviso por su ventanita no se vería nunca:
 * quien elige cómo avisar usa esto para volver al centro de notificaciones del sistema. Con el auxiliar de otro proceso
 * del agente (`useRunningHelper`) no se puede saber, y se asume que está.
 */
export const popupAlive = () => progressSupported() && (!spawnHelper || (helper !== null && helper.exitCode === null && !helper.killed));

/**
 * Progreso (o cualquier estado que se reemplaza seguido). Se escribe como mucho cada 150 ms.
 * @param {{ title: string, text?: string, pct?: number|null, bar?: boolean, tone?: string, closeInMs?: number }} state
 *   `pct` null con `bar` = barra indeterminada. `closeInMs` = se oculta sola después.
 */
export function showProgress(state, { force = false } = {}) {
    if (!progressSupported()) return;

    pendingState = state;
    const wait = Math.max(THROTTLE_MS - (Date.now() - lastWrite), messageUntil - Date.now());
    if (!force && wait > 0) {
        pendingTimer ??= setTimeout(flushPending, wait);
        return;
    }
    if (force && messageUntil > Date.now()) {
        pendingTimer ??= setTimeout(flushPending, messageUntil - Date.now());
        return;
    }
    clearTimeout(pendingTimer);
    pendingTimer = null;
    pendingState = null;
    write(state);
}

function flushPending() {
    pendingTimer = null;
    if (messageUntil > Date.now()) {
        pendingTimer = setTimeout(flushPending, messageUntil - Date.now());
        return;
    }
    if (pendingState) {
        const state = pendingState;
        pendingState = null;
        write(state);
    } else if (activePrompt) {
        write(activePrompt.state);
    }
}

/**
 * Aviso corto: se queda 6 s (10 s si es un error, 12 s si tiene botón, 20 s con foto) aunque
 * llegue progreso mientras tanto. `action` = botón opcional ({ label, run }): al tocarlo corre
 * `run`. `image` = ruta de un JPEG/PNG local que se muestra grande debajo del texto (la foto de
 * la cámara al terminar una impresión). Devuelve cuánto se queda (ms).
 */
export function showMessage(title, text, tone = 'info', action = null, { image = null, icon = null, actions = null, durationMs = null } = {}) {
    if (!progressSupported()) return 0;

    // `actions` = hasta dos botones ({ label, run }); `action` = uno solo (como antes).
    const list = (Array.isArray(actions) && actions.length > 0 ? actions : action ? [action] : []).slice(0, 2);
    const duration = durationMs ?? (image ? 20_000 : list.length > 0 ? 12_000 : tone === 'error' ? 10_000 : 6_000);
    clearTimeout(pendingTimer);
    pendingTimer = null;
    messageUntil = 0;
    stopMessageAction();

    let prompt = null;
    if (list.length > 0) {
        const id = randomUUID();
        prompt = { id, actions: list.map((a, i) => ({ id: String(i), label: a.label })) };
        rmSync(RESPONSE, { force: true });
        const poll = setInterval(() => {
            const res = readResponse();
            if (res?.id !== id) return;
            stopMessageAction();
            try {
                list[Number(res.action)]?.run();
            } catch (err) {
                warn(`Popup error: ${err.message}`);
            }
        }, 300);
        messageAction = { id, poll, until: setTimeout(stopMessageAction, duration) };
    }

    write({ title, text, bar: false, tone, closeInMs: duration, prompt, image, icon });
    messageUntil = Date.now() + duration;
    // Al terminar: lo que haya quedado de progreso, o la pregunta pendiente.
    pendingTimer = setTimeout(flushPending, duration);

    return duration;
}

/** Oculta el progreso (si hay una pregunta pendiente, vuelve a mostrarla). */
export function hideProgress() {
    if (!progressSupported() || lastWrite === 0) return;
    pendingState = null;
    if (messageUntil > Date.now()) return; // el aviso se cierra solo y después flushPending decide
    clearTimeout(pendingTimer);
    pendingTimer = null;
    write(activePrompt ? activePrompt.state : { title: '', closeInMs: 0 });
}

/**
 * Pregunta con botones. Devuelve el `id` de la acción elegida, o null si no contestaron en
 * `timeoutMs` (o si cerraron la ventanita). Una sola pregunta a la vez.
 * @param {{ title: string, text: string, actions: {id: string, label: string}[], timeoutMs?: number }} opts
 */
export function askInPopup({ title, text, actions, timeoutMs = 10 * 60_000 }) {
    if (!progressSupported()) return Promise.resolve(null);
    if (activePrompt) finishPrompt(null);

    return new Promise((resolve) => {
        const id = randomUUID();
        rmSync(RESPONSE, { force: true });
        activePrompt = {
            id,
            resolve,
            state: { title, text, bar: false, tone: 'info', prompt: { id, actions } },
            poll: setInterval(() => {
                const res = readResponse();
                if (res?.id === id) finishPrompt(res.action ?? null);
            }, 300),
            timeout: setTimeout(() => finishPrompt(null), timeoutMs),
        };
        if (messageUntil <= Date.now()) write(activePrompt.state);
    });
}

function readResponse() {
    try {
        return JSON.parse(readFileSync(RESPONSE, 'utf8'));
    } catch {
        return null;
    }
}

function stopMessageAction() {
    if (!messageAction) return;
    clearInterval(messageAction.poll);
    clearTimeout(messageAction.until);
    messageAction = null;
}

function finishPrompt(action) {
    const prompt = activePrompt;
    if (!prompt) return;
    activePrompt = null;
    clearInterval(prompt.poll);
    clearTimeout(prompt.timeout);
    rmSync(RESPONSE, { force: true });
    if (messageUntil <= Date.now() && !pendingState) write({ title: '', closeInMs: 0 });
    prompt.resolve(action);
}

function write(state) {
    lastWrite = Date.now();
    const data = JSON.stringify({
        app: APP_TITLE,
        title: state.title,
        text: state.text ?? '',
        pct: typeof state.pct === 'number' ? Math.max(0, Math.min(100, Math.round(state.pct))) : null,
        bar: state.bar ?? true,
        tone: state.tone ?? 'progress',
        prompt: state.prompt ?? null,
        image: state.image ?? null,
        icon: state.icon ?? null,
        kind: state.kind ?? null,
        updated: lastWrite,
        closeAt: state.closeInMs !== undefined ? lastWrite + state.closeInMs : null,
    });

    try {
        ensureDir(STATE_DIR);
        const tmp = `${STATE}.tmp`;
        writeFileSync(tmp, data);
        try {
            renameSync(tmp, STATE);
        } catch {
            writeFileSync(STATE, data); // Windows: el auxiliar lo tenía abierto justo ahora
        }
    } catch (err) {
        warn(`Popup error: ${err.message}`);
        return;
    }

    if (state.closeInMs !== 0) ensureHelper();
    watchKindClose(state.kind && state.closeInMs !== 0);
}

/** Avisa cuando cierran con la ✕ una ventanita con `kind` (ej. 'drive'). Una sola vez por cierre. */
export function onKindClosed(kind, handler) {
    kindClosedHandlers.set(kind, handler);
}

function watchKindClose(active) {
    if (!active) {
        clearInterval(kindPoll);
        kindPoll = null;
        return;
    }
    if (kindPoll) return;
    kindPoll = setInterval(() => {
        const res = readResponse();
        if (res?.action !== 'close-kind') return;
        rmSync(RESPONSE, { force: true });
        try {
            kindClosedHandlers.get(res.kind)?.();
        } catch (err) {
            warn(`Popup error: ${err.message}`);
        }
    }, 400);
    kindPoll.unref?.();
}

// --- Ícono en la barra de menú (macOS) / bandeja (Windows) ------------------------------

/**
 * Ícono del agente con su menú. Mientras el agente corre, el auxiliar queda abierto (el agente
 * renueva `alive` cada 15 s); si el agente muere, a los 60 s se va el ícono.
 * @param {{ status: string, icon?: 'idle'|'busy'|'paused'|'error', menu: TrayItem[], default?: string, badge?: number, live?: object|null, pill?: object|null }} state
 *   `status`: tooltip del ícono. `menu`: el menú entero, en orden. `default`: acción del doble
 *   click en Windows. `badge`: número sobre el ícono (notificaciones sin leer; 0 = sin número).
 * @param {(action: string) => void} onAction  click en un ítem del menú
 *
 * @typedef {{ label?: string, id?: string, icon?: keyof typeof TRAY_ICONS, disabled?: boolean, bold?: boolean, separator?: boolean, children?: TrayItem[] }} TrayItem
 */
export function startTray(state, onAction) {
    if (!progressSupported()) return;
    stopTray();
    tray = {
        state: { icon: 'idle', ...state },
        onAction,
        heartbeat: setInterval(writeTray, TRAY_HEARTBEAT_MS),
        poll: setInterval(() => {
            let res;
            try {
                res = JSON.parse(readFileSync(TRAY_ACTION, 'utf8'));
            } catch {
                return;
            }
            rmSync(TRAY_ACTION, { force: true });
            if (typeof res?.action === 'string') {
                try {
                    tray?.onAction(res.action);
                } catch (err) {
                    warn(`Tray error: ${err.message}`);
                }
            }
        }, 500),
    };
    rmSync(TRAY_ACTION, { force: true });
    writeTray();
}

/** Cambia estado / ícono / ítems del menú (sólo escribe si algo cambió). */
export function updateTray(partial) {
    if (!tray) return;
    const next = { ...tray.state, ...partial };
    if (JSON.stringify(next) === JSON.stringify(tray.state)) return;
    tray.state = next;
    writeTray();
}

export function stopTray() {
    if (!tray) return;
    clearInterval(tray.heartbeat);
    clearInterval(tray.poll);
    tray = null;
    rmSync(TRAY, { force: true });
}

/**
 * Íconos de los ítems del menú (`icon` de cada TrayItem). macOS: SF Symbols (macOS 11+,
 * template: se adaptan a claro/oscuro). Windows: glifo de Segoe Fluent Icons (Windows 11) o
 * Segoe MDL2 Assets (Windows 10), mismos códigos en las dos.
 */
const TRAY_ICONS = {
    login: { sf: 'person.crop.circle', glyph: 0xE77B },
    update: { sf: 'arrow.down.circle', glyph: 0xE896 },
    pause: { sf: 'pause.circle', glyph: 0xE769 },
    resume: { sf: 'play.circle', glyph: 0xE768 },
    inbox: { sf: 'tray.full', glyph: 0xE8A7 },
    notifications: { sf: 'bell', glyph: 0xEA8F },
    recent: { sf: 'clock.arrow.circlepath', glyph: 0xE81C },
    upload: { sf: 'square.and.arrow.up', glyph: 0xE898 },
    printer: { sf: 'printer', glyph: 0xE749 },
    folder: { sf: 'folder', glyph: 0xE8B7 },
    cloud: { sf: 'icloud.and.arrow.up', glyph: 0xE753 },
    settings: { sf: 'gearshape', glyph: 0xE713 },
    check: { sf: 'arrow.clockwise', glyph: 0xE72C },
    log: { sf: 'doc.text', glyph: 0xE8A5 },
    quit: { sf: 'power', glyph: 0xE7E8 },
};

/** `icon` → `sf` / `glyph` para el auxiliar de cada plataforma. */
function withIcons(items = []) {
    return items.map((it) => {
        const icon = TRAY_ICONS[it.icon];
        const out = icon ? { ...it, sf: icon.sf, glyph: String.fromCharCode(icon.glyph) } : it;
        return it.children ? { ...out, children: withIcons(it.children) } : out;
    });
}

function writeTray() {
    if (!tray) return;
    try {
        ensureDir(STATE_DIR);
        // `pid`: el auxiliar sólo atiende el ícono del agente que lo lanzó (si otro agente toma
        // la posta, el auxiliar viejo se cierra en vez de dejar dos íconos).
        writeFileSync(TRAY, JSON.stringify({ app: APP_TITLE, ...tray.state, menu: withIcons(tray.state.menu), pid: process.pid, alive: Date.now() }));
    } catch (err) {
        warn(`Tray error: ${err.message}`);
        return;
    }
    ensureHelper();
}

/**
 * Deja el script del auxiliar de Windows en la carpeta de estado y devuelve su ruta. Con BOM
 * UTF-8: sin él, PowerShell 5.1 lee el archivo como ANSI y rompe los acentos y los «…».
 */
function windowsHelperScript() {
    const file = join(STATE_DIR, 'tray-helper.ps1');
    const content = '\uFEFF' + WINDOWS_SCRIPT;
    try {
        if (readFileSync(file, 'utf8') === content) return file;
    } catch {
        // no existe todavía
    }
    ensureDir(STATE_DIR);
    writeFileSync(file, content, 'utf8');
    return file;
}

/** Deja el estilo nuevo de Windows en la carpeta de estado (mismo BOM UTF-8 que el auxiliar) y devuelve su ruta. */
function windowsModernScript() {
    const file = join(STATE_DIR, 'tray-modern.ps1');
    const content = '\uFEFF' + WINDOWS_MODERN_SCRIPT;
    try {
        if (readFileSync(file, 'utf8') === content) return file;
    } catch {
        // no existe todavía
    }
    ensureDir(STATE_DIR);
    writeFileSync(file, content, 'utf8');
    return file;
}

/** Deja el auxiliar de Linux (Python) en la carpeta de estado y devuelve su ruta. */
function linuxHelperScript() {
    const file = join(STATE_DIR, 'tray-helper.py');
    try {
        if (readFileSync(file, 'utf8') === LINUX_SCRIPT) return file;
    } catch {
        // no existe todavía
    }
    ensureDir(STATE_DIR);
    writeFileSync(file, LINUX_SCRIPT, 'utf8');
    return file;
}

/** Las últimas líneas de tray-helper.log en una sola línea (vacío si no hay nada: el auxiliar cayó sin poder escribir). */
function helperLogTail() {
    try {
        const lines = readFileSync(HELPER_LOG, 'utf8').trim().split('\n').slice(-6);
        return lines.join(' | ').slice(-600) || '(empty)';
    } catch {
        return '(none)';
    }
}

/** Abre el log del auxiliar para agregar; si creció de más, arranca de cero. */
function helperLogFd() {
    try {
        ensureDir(STATE_DIR);
        if (existsSync(HELPER_LOG) && statSync(HELPER_LOG).size > HELPER_LOG_MAX) rmSync(HELPER_LOG, { force: true });

        return openSync(HELPER_LOG, 'a');
    } catch {
        return 'ignore';
    }
}

function ensureHelper() {
    if (!spawnHelper) return;
    if (helper && helper.exitCode === null && !helper.killed) return;

    try {
        const env = { ...process.env, PA_STATE: STATE, PA_RESPONSE: RESPONSE, PA_TRAY: TRAY, PA_TRAY_ACTION: TRAY_ACTION, PA_ICON: TRAY_ICON_ICO_BASE64, PA_OWNER: String(process.pid), PA_LOG: HELPER_LOG };
        if (platform() === 'win32') {
            env.PA_MODERN = windowsModernScript();
            // Por archivo y no con -EncodedCommand: el script en base64 pasa de los 32.767
            // caracteres que admite la línea de comandos de Windows (CreateProcess falla y no
            // aparecen ni la ventanita ni el ícono de la bandeja).
            helper = spawn('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-WindowStyle', 'Hidden',
                '-File', windowsHelperScript(),
            ], { env, stdio: 'ignore', windowsHide: false });
        } else if (platform() === 'linux') {
            // Con XWayland (DISPLAY) se fuerza X11: en Wayland puro una ventana no puede ubicarse sola.
            if (process.env.DISPLAY) env.GDK_BACKEND = 'x11';
            helper = spawn('python3', [linuxHelperScript()], { env, stdio: ['ignore', 'ignore', helperLogFd()] });
        } else {
            // El error con que cae el auxiliar (si cae) queda en tray-helper.log: sin terminal no se vería.
            helper = spawn('osascript', ['-l', 'JavaScript', '-e', MAC_SCRIPT], { env, stdio: ['ignore', 'ignore', helperLogFd()] });
        }
        const startedAt = Date.now();
        helper.on('exit', (code, signal) => {
            helper = null;
            // El log del auxiliar vive en la computadora del cliente: se copia al log normal (el que se ve desde el servidor)
            // junto con cuánto vivió y en qué sistema, que es lo que ayuda a distinguir un cierre al arrancar de uno más tarde.
            if ((code !== 0 && code !== null) || signal) {
                const how = signal ? `killed (${signal})` : `exited (code ${code})`;
                warn(`Tray helper ${how} after ${Math.round((Date.now() - startedAt) / 1000)}s on ${platform()} ${release()}; helper log: ${helperLogTail()}`);
            }
        });
        helper.on('error', (err) => {
            helper = null;
            warn(`Popup error: ${err.message}`);
        });
    } catch (err) {
        helper = null;
        warn(`Popup error: ${err.message}`);
    }
}

// Ventana sin bordes, siempre arriba, sin foco (WS_EX_NOACTIVATE) y fuera de la barra de
// tareas (WS_EX_TOOLWINDOW). C# 5 (el compilador de .NET Framework que usa Add-Type).
const WINDOWS_SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System.Windows.Forms;
public class PrismaPopup : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get { CreateParams cp = base.CreateParams; cp.ExStyle |= 0x08000000 | 0x00000080 | 0x00000008; return cp; }
    }
}
'@
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PrismaNative {
    [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr handle);
}
'@
[System.Windows.Forms.Application]::EnableVisualStyles()

$path = $env:PA_STATE
$resp = $env:PA_RESPONSE
$W = 360; $H = 104
$f = New-Object PrismaPopup
$f.FormBorderStyle = 'None'; $f.ShowInTaskbar = $false; $f.TopMost = $true; $f.StartPosition = 'Manual'
$f.Size = New-Object Drawing.Size($W, $H); $f.BackColor = [Drawing.Color]::White
$wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Location = New-Object Drawing.Point(($wa.Right - $W - 16), ($wa.Bottom - $H - 16))
$f.Add_Paint({ $_.Graphics.DrawRectangle((New-Object Drawing.Pen([Drawing.Color]::FromArgb(209, 213, 219))), 0, 0, $f.Width - 1, $f.Height - 1) })

$app = New-Object Windows.Forms.Label
$app.Font = New-Object Drawing.Font('Segoe UI', 8); $app.ForeColor = [Drawing.Color]::FromArgb(107, 114, 128)
$app.Location = New-Object Drawing.Point(14, 10); $app.Size = New-Object Drawing.Size(($W - 48), 16)

$title = New-Object Windows.Forms.Label
$title.Font = New-Object Drawing.Font('Segoe UI Semibold', 10); $title.AutoEllipsis = $true
$title.Location = New-Object Drawing.Point(14, 27); $title.Size = New-Object Drawing.Size(($W - 28), 20)

$text = New-Object Windows.Forms.Label
$text.Font = New-Object Drawing.Font('Segoe UI', 9); $text.ForeColor = [Drawing.Color]::FromArgb(75, 85, 99); $text.AutoEllipsis = $true
$text.Location = New-Object Drawing.Point(14, 48); $text.Size = New-Object Drawing.Size(($W - 28), 18)

$bar = New-Object Windows.Forms.ProgressBar
$bar.Location = New-Object Drawing.Point(14, 78); $bar.Size = New-Object Drawing.Size(($W - 28), 10); $bar.Minimum = 0; $bar.Maximum = 100

# ✕ para cerrarla antes de tiempo (en una pregunta cuenta como «Más tarde»).
$close = New-Object Windows.Forms.Label
$close.Text = [string][char]0x2715; $close.Font = New-Object Drawing.Font('Segoe UI', 9)
$close.ForeColor = [Drawing.Color]::FromArgb(156, 163, 175); $close.TextAlign = 'MiddleCenter'; $close.Cursor = [Windows.Forms.Cursors]::Hand
$close.Location = New-Object Drawing.Point(($W - 30), 6); $close.Size = New-Object Drawing.Size(22, 22)
$close.Add_MouseEnter({ $close.ForeColor = [Drawing.Color]::FromArgb(55, 65, 81) })
$close.Add_MouseLeave({ $close.ForeColor = [Drawing.Color]::FromArgb(156, 163, 175) })

# Photo under the text (camera snapshot when a print finishes). The form grows by $script:extra
# and the bar/buttons move down. ASCII only in this script: bun --minify escapes the rest.
$IMG_H = 180; $IMG_GAP = 10
$pic = New-Object Windows.Forms.PictureBox
$pic.Location = New-Object Drawing.Point(14, 72); $pic.Size = New-Object Drawing.Size(($W - 28), $IMG_H)
$pic.SizeMode = 'Zoom'; $pic.BackColor = [Drawing.Color]::FromArgb(243, 244, 246); $pic.Visible = $false
$script:imgPath = $null
$script:extra = 0

$f.Controls.AddRange(@($close, $app, $title, $text, $bar, $pic))

# Click = ocultar hasta el próximo cambio de estado (con una pregunta, sólo los botones).
$script:dismissed = 0
$script:shownAt = 0
$script:kind = $null
$script:promptId = $null
$script:btns = @()
$script:closable = $true
$hide = { if ($script:closable) { $script:dismissed = $script:shownAt; $f.Hide() } }
$f.Add_Click($hide); $app.Add_Click($hide); $title.Add_Click($hide); $text.Add_Click($hide); $bar.Add_Click($hide); $pic.Add_Click($hide)
$close.Add_Click({
    if ($script:promptId -and -not $script:closable) {
        [IO.File]::WriteAllText($resp, (@{ id = $script:promptId; action = 'dismiss' } | ConvertTo-Json -Compress))
    } elseif ($script:kind -and -not $script:promptId) {
        # Una ventanita de un tipo (ej. el progreso de Drive): cerrarla con la X es un «no la quiero».
        [IO.File]::WriteAllText($resp, (@{ id = [guid]::NewGuid().ToString(); action = 'close-kind'; kind = [string]$script:kind } | ConvertTo-Json -Compress))
    }
    $script:dismissed = $script:shownAt
    $f.Hide()
})

function Set-Buttons($s) {
    $id = if ($s.prompt) { $s.prompt.id } else { $null }
    if ($id -eq $script:promptId) { return }
    foreach ($b in $script:btns) { $f.Controls.Remove($b); $b.Dispose() }
    $script:btns = @()
    $script:promptId = $id
    if (-not $id) { return }
    $x = $W - 14
    foreach ($a in @($s.prompt.actions)) {
        $b = New-Object Windows.Forms.Button
        $b.Text = $a.label; $b.Tag = $a.id; $b.FlatStyle = 'System'
        $b.Font = New-Object Drawing.Font('Segoe UI', 9)
        $w = [Math]::Max(96, $b.GetPreferredSize([Drawing.Size]::Empty).Width + 16)
        $x -= $w
        $b.Size = New-Object Drawing.Size($w, 28); $b.Location = New-Object Drawing.Point($x, (70 + $script:extra))
        $x -= 8
        $b.Add_Click({
            param($sender)
            [IO.File]::WriteAllText($resp, (@{ id = $script:promptId; action = [string]$sender.Tag } | ConvertTo-Json -Compress))
            $script:dismissed = $script:shownAt
            $f.Hide()
        })
        $f.Controls.Add($b)
        $script:btns += $b
    }
}

function Set-Image($p) {
    if ($p -eq $script:imgPath) { return }
    $script:imgPath = $p
    if ($pic.Image) { $old = $pic.Image; $pic.Image = $null; $old.Dispose() }
    $img = $null
    if ($p -and (Test-Path $p)) {
        # Copy to a Bitmap and close the stream: FromFile would keep the file locked.
        try {
            $ms = New-Object IO.MemoryStream(, [IO.File]::ReadAllBytes($p))
            $tmp = [Drawing.Image]::FromStream($ms)
            $img = New-Object Drawing.Bitmap($tmp)
            $tmp.Dispose(); $ms.Dispose()
        } catch { $img = $null }
    }
    $pic.Image = $img; $pic.Visible = [bool]$img
    $script:extra = if ($img) { $IMG_H + $IMG_GAP } else { 0 }
    $h = $H + $script:extra
    $f.Size = New-Object Drawing.Size($W, $h)
    $f.Location = New-Object Drawing.Point(($wa.Right - $W - 16), ($wa.Bottom - $h - 16))
    $bar.Top = 78 + $script:extra
    foreach ($b in $script:btns) { $b.Top = 70 + $script:extra }
    $f.Invalidate()
}

# --- Ícono en la bandeja (el de Prisma; con un punto de color si sube o hay un problema) ---
$trayPath = $env:PA_TRAY
$trayActionPath = $env:PA_TRAY_ACTION
$baseIcon = New-Object Drawing.Icon((New-Object IO.MemoryStream(, [Convert]::FromBase64String($env:PA_ICON))), 16, 16)
$ni = New-Object Windows.Forms.NotifyIcon
$ni.Icon = $baseIcon
$menu = New-Object Windows.Forms.ContextMenuStrip
$ni.ContextMenuStrip = $menu
$script:trayKey = ''
$script:trayIconState = ''
$script:spin = 0
$script:iconCache = @{} # un ícono por estado/número/cuadro: GetHicon no se libera, no regenerarlos
$script:trayFirst = $null

function Send-TrayAction($action) {
    [IO.File]::WriteAllText($trayActionPath, (@{ id = [guid]::NewGuid().ToString(); action = [string]$action } | ConvertTo-Json -Compress))
}
$ni.Add_MouseDoubleClick({ if ($script:trayFirst) { Send-TrayAction $script:trayFirst } })

function New-Brush($r, $g, $b) { return New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb($r, $g, $b)) }

# Color de cada tono del estado (el mismo vocabulario que usa macOS).
function Get-LiveColor($tone) {
    switch ([string]$tone) {
        'blue' { return [Drawing.Color]::FromArgb(59, 130, 246) }
        'green' { return [Drawing.Color]::FromArgb(22, 163, 74) }
        'red' { return [Drawing.Color]::FromArgb(220, 38, 38) }
        'orange' { return [Drawing.Color]::FromArgb(249, 115, 22) }
        'yellow' { return [Drawing.Color]::FromArgb(234, 179, 8) }
        default { return [Drawing.Color]::FromArgb(107, 114, 128) }
    }
}

# El ícono se dibuja entero en vectores (espacio de 32x32, como public/favicon.svg) al tamaño que
# pide la bandeja. Antes se partía de $baseIcon.ToBitmap(): con el ICO de entradas PNG sale ruido
# (puntitos de colores) y encima se pintaba en 16 px fijos aunque la pantalla pida más.
function Get-TrayIcon($state, $badge, $frame, $live) {
    $size = [Windows.Forms.SystemInformation]::SmallIconSize.Width
    if ($size -lt 16) { $size = 16 }
    $bmp = New-Object Drawing.Bitmap($size, $size, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.PixelOffsetMode = 'HighQuality'
    $g.Clear([Drawing.Color]::Transparent)
    $g.ScaleTransform($size / 32.0, $size / 32.0)

    # Fondo índigo redondeado + cubo blanco (el favicon).
    $gp = New-Object Drawing.Drawing2D.GraphicsPath
    $gp.AddArc(0, 0, 14, 14, 180, 90); $gp.AddArc(18, 0, 14, 14, 270, 90)
    $gp.AddArc(18, 18, 14, 14, 0, 90); $gp.AddArc(0, 18, 14, 14, 90, 90)
    $gp.CloseFigure()
    $g.FillPath((New-Brush 79 70 229), $gp)
    $pen = New-Object Drawing.Pen([Drawing.Color]::White, 1.8)
    $pen.StartCap = 'Round'; $pen.EndCap = 'Round'; $pen.LineJoin = 'Round'
    $cube = [Drawing.PointF[]]@(
        (New-Object Drawing.PointF(25, 10.5)), (New-Object Drawing.PointF(16, 6)), (New-Object Drawing.PointF(7, 10.5)),
        (New-Object Drawing.PointF(7, 21.5)), (New-Object Drawing.PointF(16, 26)), (New-Object Drawing.PointF(25, 21.5)))
    $g.DrawPolygon($pen, $cube)
    $g.DrawLines($pen, [Drawing.PointF[]]@((New-Object Drawing.PointF(7, 10.5)), (New-Object Drawing.PointF(16, 15)), (New-Object Drawing.PointF(25, 10.5))))
    $g.DrawLine($pen, 16, 15, 16, 26)

    if ($live -and $state -ne 'paused' -and $state -ne 'error') {
        # Una impresión o subida en curso: anillo con su avance (como en macOS); sin porcentaje, un arco que gira.
        $g.FillEllipse((New-Brush 255 255 255), 12, 12, 20, 20)
        $track = New-Object Drawing.Pen([Drawing.Color]::FromArgb(209, 213, 219), 3.4)
        $g.DrawEllipse($track, 15, 15, 14, 14)
        $ring = New-Object Drawing.Pen((Get-LiveColor $live.tone), 3.4)
        $ring.StartCap = 'Round'; $ring.EndCap = 'Round'
        $lp = 0.0
        if ($live.pct -ne $null) { $lp = [double]$live.pct }
        if ($lp -gt 0) { $g.DrawArc($ring, 15, 15, 14, 14, -90, [single][Math]::Max(10.0, [Math]::Min(360.0, 3.6 * $lp))) }
        else { $g.DrawArc($ring, 15, 15, 14, 14, ($frame * 45), 100) }
    } elseif ($state -eq 'paused') {
        # Pausa: disco ámbar con dos barras blancas, abajo a la derecha.
        $g.FillEllipse((New-Brush 255 255 255), 13, 13, 19, 19)
        $g.FillEllipse((New-Brush 245 158 11), 14.5, 14.5, 16, 16)
        $g.FillRectangle((New-Brush 255 255 255), 18.5, 18.5, 3, 8)
        $g.FillRectangle((New-Brush 255 255 255), 23.5, 18.5, 3, 8)
    } elseif ($state -eq 'busy') {
        # Subiendo: disco blanco con un arco verde que gira (un cuadro por cada 250 ms).
        $g.FillEllipse((New-Brush 255 255 255), 13, 13, 19, 19)
        $arc = New-Object Drawing.Pen([Drawing.Color]::FromArgb(22, 163, 74), 3.2)
        $arc.StartCap = 'Round'; $arc.EndCap = 'Round'
        $g.DrawArc($arc, 17, 17, 11, 11, ($frame * 45), 250)
    } elseif ($state -eq 'error') {
        $g.FillEllipse((New-Brush 255 255 255), 13, 13, 19, 19)
        $g.FillEllipse((New-Brush 220 38 38), 14.5, 14.5, 16, 16)
        $g.FillRectangle((New-Brush 255 255 255), 21, 18, 3, 6.5)
        $g.FillEllipse((New-Brush 255 255 255), 20.8, 25, 3.4, 3.4)
    }
    if ($badge -gt 0) {
        # Notificaciones sin leer: círculo rojo con el número arriba a la derecha.
        $txt = if ($badge -gt 9) { '9+' } else { [string]$badge }
        $g.FillEllipse((New-Brush 255 255 255), 15, -1, 18, 18)
        $g.FillEllipse((New-Brush 220 38 38), 16, 0, 16, 16)
        $font = New-Object Drawing.Font('Segoe UI', $(if ($txt.Length -gt 1) { 8 } else { 10 }), [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
        $sf = New-Object Drawing.StringFormat; $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
        $g.DrawString($txt, $font, [Drawing.Brushes]::White, (New-Object Drawing.RectangleF(16, 0, 16, 16)), $sf)
    }
    $g.Dispose()
    $hicon = $bmp.GetHicon()
    $icon = [Drawing.Icon]::FromHandle($hicon).Clone()
    [PrismaNative]::DestroyIcon($hicon) | Out-Null
    $bmp.Dispose()
    return $icon
}

# Íconos de los ítems: un glifo de la fuente de íconos de Windows dibujado en 16x16.
$script:glyphFont = $null
$families = (New-Object Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }
foreach ($name in @('Segoe Fluent Icons', 'Segoe MDL2 Assets')) {
    if ($families -contains $name) { $script:glyphFont = New-Object Drawing.Font($name, 9, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Point); break }
}
$script:glyphCache = @{}
function Get-MenuGlyph([string]$ch) {
    if (-not $script:glyphFont -or -not $ch) { return $null }
    if (-not $script:glyphCache.ContainsKey($ch)) {
        $bmp = New-Object Drawing.Bitmap(16, 16)
        $g = [Drawing.Graphics]::FromImage($bmp)
        $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $sf = New-Object Drawing.StringFormat; $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
        $g.DrawString($ch, $script:glyphFont, (New-Object Drawing.SolidBrush([Drawing.Color]::FromArgb(55, 65, 81))), (New-Object Drawing.RectangleF(0, 0, 16, 16)), $sf)
        $g.Dispose()
        $script:glyphCache[$ch] = $bmp
    }
    return $script:glyphCache[$ch]
}

function Add-TrayItems($coll, $items) {
    foreach ($it in @($items)) {
        if ($it.separator) { [void]$coll.Add((New-Object Windows.Forms.ToolStripSeparator)); continue }
        $mi = New-Object Windows.Forms.ToolStripMenuItem([string]$it.label)
        if ($it.glyph) { $img = Get-MenuGlyph ([string]$it.glyph); if ($img) { $mi.Image = $img } }
        if ($it.bold) { $mi.Font = New-Object Drawing.Font($mi.Font, [Drawing.FontStyle]::Bold) }
        if ($it.children) { Add-TrayItems $mi.DropDownItems $it.children }
        elseif ($it.id) {
            $mi.Tag = [string]$it.id
            $mi.Add_Click({ param($sender) Send-TrayAction $sender.Tag })
        }
        if ($it.disabled) { $mi.Enabled = $false }
        [void]$coll.Add($mi)
    }
}

function Update-Tray($t, $alive) {
    if (-not $alive) { $ni.Visible = $false; return }
    # [char] y no el punto medio ni los tres puntos escritos: bun build --minify pasa lo no-ASCII
    # de un String.raw a escapes u+XXXX y PowerShell los mostraba tal cual en el tooltip.
    $tip = "$($t.app) $([char]0x00B7) $($t.status)"
    $ni.Text = if ($tip.Length -gt 63) { $tip.Substring(0, 62) + [char]0x2026 } else { $tip }
    $state = if ($t.icon) { [string]$t.icon } else { 'idle' }
    $badge = if ($t.badge) { [int]$t.badge } else { 0 }
    $live = $null
    $liveKey = ''
    if ($script:modern -and $t.live) { $live = $t.live; $liveKey = "$($live.tone)|$([int]([double]$live.pct / 5))" }
    $spins = ($state -eq 'busy') -or ($live -and -not [int]$live.pct)
    if ($spins) { $script:spin = ($script:spin + 1) % 8 } else { $script:spin = 0 }
    $iconKey = "$state|$badge|$($script:spin)|$liveKey"
    if ($iconKey -ne $script:trayIconState) {
        if (-not $script:iconCache.ContainsKey($iconKey)) { $script:iconCache[$iconKey] = Get-TrayIcon $state $badge $script:spin $live }
        $ni.Icon = $script:iconCache[$iconKey]
        $script:trayIconState = $iconKey
    }
    $script:trayFirst = $t.default
    $key = $t.menu | ConvertTo-Json -Compress -Depth 8
    if ($key -ne $script:trayKey) {
        $script:trayKey = $key
        $menu.Items.Clear()
        Add-TrayItems $menu.Items $t.menu
    }
    $ni.Visible = $true
}

function Close-All { $timer.Stop(); $ni.Visible = $false; $ni.Dispose(); $f.Close(); $ctx.ExitThread() }

$ctx = New-Object Windows.Forms.ApplicationContext
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

    $t = $null
    if (Test-Path $trayPath) { try { $t = [IO.File]::ReadAllText($trayPath, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { $t = $null } }
    $fresh = $t -and ($now - $t.alive) -lt 60000
    # Otro agente (ej. el reiniciado tras actualizar) tiene su propio auxiliar: éste sobra.
    if ($fresh -and [int]$t.pid -ne [int]$env:PA_OWNER) { Close-All; return }
    $trayAlive = $fresh
    # Un error armando el menú no puede tirar abajo el auxiliar (se iría el ícono y la ventanita).
    try { Update-Tray $t $trayAlive } catch { }
    if ($script:modern -and $trayAlive) { try { Update-Modern $t } catch { } }

    $s = $null
    if (Test-Path $path) { try { $s = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json } catch { return } }
    # Sin cambios en un minuto (salvo una pregunta abierta) y sin ícono vivo: el agente terminó o murió.
    $idle = (-not $s) -or ((-not $s.prompt -or $s.closeAt -ne $null) -and ($now - $s.updated) -gt 60000)
    if ($idle -and -not $trayAlive) { Close-All; return }
    if ($idle) { if ($f.Visible) { $f.Hide() }; return }
    $closed = ($s.closeAt -ne $null) -and ($now -ge $s.closeAt)
    if ($closed -or $s.updated -le $script:dismissed) { if ($f.Visible) { $f.Hide() }; return }

    $script:shownAt = $s.updated
    $script:kind = $s.kind
    # Una pregunta sólo se cierra con sus botones; un aviso con botón, también con un click.
    $script:closable = (-not $s.prompt) -or ($s.closeAt -ne $null)
    $app.Text = $s.app
    $title.Text = $s.title
    $text.Text = $s.text
    $title.ForeColor = switch ($s.tone) { 'error' { [Drawing.Color]::FromArgb(185, 28, 28) } 'success' { [Drawing.Color]::FromArgb(4, 120, 87) } default { [Drawing.Color]::FromArgb(17, 24, 39) } }
    Set-Image $s.image
    Set-Buttons $s
    $bar.Visible = [bool]$s.bar -and -not $s.prompt
    if ($bar.Visible) {
        if ($s.pct -eq $null) { $bar.Style = 'Marquee'; $bar.MarqueeAnimationSpeed = 30 }
        else {
            if ($bar.Style -ne 'Continuous') { $bar.MarqueeAnimationSpeed = 0; $bar.Style = 'Continuous' }
            # Windows anima cada subida de valor y la barra queda atrás, a los saltos. Bajar
            # se dibuja al instante: se pasa uno de largo y se vuelve.
            $v = [int]$s.pct
            if ($v -lt 100) { $bar.Value = $v + 1; $bar.Value = $v }
            else { $bar.Value = 100; $bar.Value = 99; $bar.Value = 100 }
        }
    }
    if (-not $f.Visible) { $f.Show() }
})
# El estilo nuevo (popup con tarjetas, anillo y píldora) va en otro archivo: si falla al cargar, queda el de siempre.
$script:modern = $false
if ($env:PA_MODERN -and (Test-Path $env:PA_MODERN)) {
    try { . $env:PA_MODERN; $script:modern = $true } catch { try { Add-Content -Path $env:PA_LOG -Value ('modern-ui: ' + $_.Exception.Message) } catch { } }
}
$timer.Start()
[Windows.Forms.Application]::Run($ctx)
`;

/** Estilo de las impresiones en Windows (anillo, popup con tarjetas, píldora). Va aparte para que un error acá no tire abajo el ícono. */
const WINDOWS_MODERN_SCRIPT = String.raw`
# Estilo de las impresiones en Windows: anillo en el icono, popup con tarjetas (click izquierdo) y pildora.
# Solo ASCII: el binario pasa este texto por bun --minify. Se carga desde el auxiliar con try/catch: si algo
# falla aca, el icono y el menu de siempre siguen andando.
$global:pm_dark = $false
try { $global:pm_dark = ((Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize' -ErrorAction Stop).AppsUseLightTheme -eq 0) } catch { }
function New-Rgb($r, $g, $b) { return [Drawing.Color]::FromArgb($r, $g, $b) }
if ($global:pm_dark) {
    $global:pm_bg = New-Rgb 32 33 36; $global:pm_card = New-Rgb 46 48 52; $global:pm_text = New-Rgb 243 244 246
    $global:pm_sub = New-Rgb 156 163 175; $global:pm_line = New-Rgb 68 70 75; $global:pm_track = New-Rgb 75 78 84
} else {
    $global:pm_bg = New-Rgb 255 255 255; $global:pm_card = New-Rgb 243 244 246; $global:pm_text = New-Rgb 17 24 39
    $global:pm_sub = New-Rgb 107 114 128; $global:pm_line = New-Rgb 209 213 219; $global:pm_track = New-Rgb 222 225 230
}
$global:pm_w = 360
$global:pm_fHead = New-Object Drawing.Font('Segoe UI Semibold', 11)
$global:pm_fTitle = New-Object Drawing.Font('Segoe UI Semibold', 10)
$global:pm_fSub = New-Object Drawing.Font('Segoe UI', 9)
$global:pm_fSmall = New-Object Drawing.Font('Segoe UI Semibold', 8)
$global:pm_fGlyph = $null
if ($script:glyphFont) { $global:pm_fGlyph = New-Object Drawing.Font($script:glyphFont.FontFamily, 11, [Drawing.FontStyle]::Regular, [Drawing.GraphicsUnit]::Point) }
$global:pm_sf = New-Object Drawing.StringFormat
$global:pm_sf.Trimming = 'EllipsisCharacter'; $global:pm_sf.FormatFlags = 'NoWrap'
$global:pm_key = ''; $global:pm_popup = $null; $global:pm_hiddenAt = 0
$global:pm_pillKey = ''; $global:pm_pillDismissed = ''

function New-RoundPath($w, $h, $r) {
    $gp = New-Object Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $gp.AddArc(0, 0, $d, $d, 180, 90); $gp.AddArc(($w - $d), 0, $d, $d, 270, 90)
    $gp.AddArc(($w - $d), ($h - $d), $d, $d, 0, 90); $gp.AddArc(0, ($h - $d), $d, $d, 90, 90)
    $gp.CloseFigure()
    return $gp
}

function Get-GlyphChar($sym) {
    $code = switch ($sym) { 'checkmark' { 0xE73E } 'arrow.up' { 0xE74A } 'magnifyingglass' { 0xE721 } 'pause.fill' { 0xE769 } 'exclamationmark' { 0xE7BA } 'xmark' { 0xE711 } default { 0xE749 } }
    return [string][char]$code
}

# Anillo con el avance (o un icono si no hay porcentaje): la tarjeta de una impresion o una subida.
function Draw-Ring($g, $x, $y, $d, $pct, $tone, $icon) {
    $color = Get-LiveColor $tone
    $track = New-Object Drawing.Pen($global:pm_track, 3)
    $pen = New-Object Drawing.Pen($color, 3)
    $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
    $bx = [single]($x + 2); $by = [single]($y + 2); $bd = [single]($d - 4)
    $g.DrawEllipse($track, $bx, $by, $bd, $bd)
    $p = 0.0
    if ($pct -ne $null) { $p = [double]$pct }
    if ($p -gt 0) {
        $sweep = [single]([Math]::Max(8.0, [Math]::Min(360.0, 3.6 * $p)))
        $g.DrawArc($pen, $bx, $by, $bd, $bd, [single]-90, $sweep)
    }
    $sf = New-Object Drawing.StringFormat
    $sf.Alignment = 'Center'; $sf.LineAlignment = 'Center'
    $rect = New-Object Drawing.RectangleF([single]$x, [single]$y, [single]$d, [single]$d)
    if ($icon -and $global:pm_fGlyph) {
        $br = New-Object Drawing.SolidBrush($color)
        $g.DrawString((Get-GlyphChar $icon), $global:pm_fGlyph, $br, $rect, $sf)
        $br.Dispose()
    } elseif ($p -gt 0) {
        $br = New-Object Drawing.SolidBrush($global:pm_text)
        $g.DrawString([string][int]$p, $global:pm_fSmall, $br, $rect, $sf)
        $br.Dispose()
    }
    $track.Dispose(); $pen.Dispose(); $sf.Dispose()
}

function New-PopupForm($w, $h) {
    $form = New-Object PrismaPopup
    $form.FormBorderStyle = 'None'; $form.ShowInTaskbar = $false; $form.TopMost = $true; $form.StartPosition = 'Manual'
    $form.BackColor = $global:pm_bg
    $form.Size = New-Object Drawing.Size($w, $h)
    $form.Add_Paint({
        param($s, $e)
        $e.Graphics.SmoothingMode = 'AntiAlias'
        $pen = New-Object Drawing.Pen($global:pm_line, 1)
        $gp = New-RoundPath ($s.Width - 1) ($s.Height - 1) 12
        $e.Graphics.DrawPath($pen, $gp)
        $pen.Dispose(); $gp.Dispose()
    })
    return $form
}

$global:pm_pop = New-PopupForm $global:pm_w 200
$global:pm_pill = New-PopupForm 340 66

$global:pm_headPaint = {
    param($s, $e)
    $p = $s.Tag
    if (-not $p) { return }
    $g = $e.Graphics
    $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'ClearTypeGridFit'
    $bt = New-Object Drawing.SolidBrush($global:pm_text)
    $bs = New-Object Drawing.SolidBrush($global:pm_sub)
    $g.DrawString([string]$p.title, $global:pm_fHead, $bt, (New-Object Drawing.RectangleF(2, 2, ($s.Width - 4), 24)), $global:pm_sf)
    $g.DrawString([string]$p.sub, $global:pm_fSub, $bs, (New-Object Drawing.RectangleF(2, 26, ($s.Width - 4), 20)), $global:pm_sf)
    if (@($p.items).Count -gt 0) {
        $bw = $s.Width - 4
        $g.TranslateTransform(2, 50)
        $trackPath = New-RoundPath $bw 6 3
        $tb = New-Object Drawing.SolidBrush($global:pm_track)
        $g.FillPath($tb, $trackPath)
        $fill = [int]($bw * [Math]::Max(0, [Math]::Min(100, [double]$p.pct)) / 100)
        if ($fill -ge 6) {
            $fillPath = New-RoundPath $fill 6 3
            $fb = New-Object Drawing.SolidBrush((Get-LiveColor $p.tone))
            $g.FillPath($fb, $fillPath)
            $fb.Dispose(); $fillPath.Dispose()
        }
        $g.ResetTransform()
        $tb.Dispose(); $trackPath.Dispose()
    }
    $bt.Dispose(); $bs.Dispose()
}

$global:pm_rowPaint = {
    param($s, $e)
    $it = $s.Tag
    if (-not $it) { return }
    $g = $e.Graphics
    $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'ClearTypeGridFit'
    Draw-Ring $g 10 10 38 $it.pct $it.tone $it.icon
    $bt = New-Object Drawing.SolidBrush($global:pm_text)
    $bs = New-Object Drawing.SolidBrush($global:pm_sub)
    $g.DrawString([string]$it.title, $global:pm_fTitle, $bt, (New-Object Drawing.RectangleF(58, 9, ($s.Width - 68), 20)), $global:pm_sf)
    $g.DrawString([string]$it.sub, $global:pm_fSub, $bs, (New-Object Drawing.RectangleF(58, 31, ($s.Width - 68), 18)), $global:pm_sf)
    $bt.Dispose(); $bs.Dispose()
}

$global:pm_rowClick = {
    param($s, $e)
    $a = $s.Tag.action
    Hide-Popup
    if ($a) { Send-TrayAction ([string]$a) }
}

$global:pm_linkClick = {
    param($s, $e)
    $a = [string]$s.Tag
    Hide-Popup
    if ($a) { Send-TrayAction $a }
}

function Place-Popup {
    $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $global:pm_pop.Location = New-Object Drawing.Point(($wa.Right - $global:pm_pop.Width - 12), ($wa.Bottom - $global:pm_pop.Height - 12))
}

function Build-Popup($p) {
    $pop = $global:pm_pop
    foreach ($c in @($pop.Controls)) { $pop.Controls.Remove($c); $c.Dispose() }
    $iw = $global:pm_w - 24
    $y = 12
    $head = New-Object Windows.Forms.Panel
    $head.Location = New-Object Drawing.Point(12, $y); $head.Size = New-Object Drawing.Size($iw, 62)
    $head.BackColor = $global:pm_bg; $head.Tag = $p
    $head.Add_Paint($global:pm_headPaint)
    $pop.Controls.Add($head)
    $y += 70
    foreach ($it in @($p.items)) {
        $row = New-Object Windows.Forms.Panel
        $row.Location = New-Object Drawing.Point(12, $y); $row.Size = New-Object Drawing.Size($iw, 58)
        $row.BackColor = $global:pm_card; $row.Tag = $it; $row.Cursor = [Windows.Forms.Cursors]::Hand
        $row.Region = New-Object Drawing.Region((New-RoundPath $iw 58 10))
        $row.Add_Paint($global:pm_rowPaint)
        $row.Add_Click($global:pm_rowClick)
        $pop.Controls.Add($row)
        $y += 64
    }
    if ($p.moreLabel) {
        $more = New-Object Windows.Forms.Label
        $more.Text = [string]$p.moreLabel; $more.Font = $global:pm_fSub; $more.ForeColor = $global:pm_sub; $more.BackColor = $global:pm_bg
        $more.Location = New-Object Drawing.Point(14, $y); $more.Size = New-Object Drawing.Size(($iw - 4), 20)
        $pop.Controls.Add($more)
        $y += 24
    }
    $y += 4
    foreach ($spec in @(@($p.monitor, 'queue', 14, $false), @($p.settings, 'settings', ($global:pm_w - 14 - 120), $true))) {
        if (-not $spec[0]) { continue }
        $lk = New-Object Windows.Forms.Label
        $lk.Text = [string]$spec[0]; $lk.Tag = [string]$spec[1]; $lk.Font = $global:pm_fSub
        $lk.ForeColor = New-Rgb 79 70 229; $lk.BackColor = $global:pm_bg; $lk.Cursor = [Windows.Forms.Cursors]::Hand
        $lk.Location = New-Object Drawing.Point($spec[2], $y); $lk.Size = New-Object Drawing.Size(120, 22)
        if ($spec[3]) { $lk.TextAlign = 'MiddleRight' } else { $lk.TextAlign = 'MiddleLeft' }
        $lk.Add_Click($global:pm_linkClick)
        $pop.Controls.Add($lk)
    }
    $y += 34
    $pop.Size = New-Object Drawing.Size($global:pm_w, $y)
    $pop.Region = New-Object Drawing.Region((New-RoundPath $global:pm_w $y 12))
    Place-Popup
    $pop.Invalidate()
}

function Hide-Popup {
    $global:pm_outside.Stop()
    if ($global:pm_pop.Visible) { $global:pm_pop.Hide() }
    $global:pm_hiddenAt = [Environment]::TickCount
}

function Show-Popup {
    if (-not $global:pm_popup) { return }
    Build-Popup $global:pm_popup
    if ($global:pm_pill.Visible) { $global:pm_pill.Hide() }
    $global:pm_pop.Show()
    $global:pm_outside.Start()
}

# Un click fuera la cierra (la ventana no toma el foco, asi que no hay Deactivate).
$global:pm_outside = New-Object Windows.Forms.Timer
$global:pm_outside.Interval = 60
$global:pm_outside.Add_Tick({
    if ($global:pm_pop.Visible -and ([Windows.Forms.Control]::MouseButtons -ne [Windows.Forms.MouseButtons]::None) -and -not $global:pm_pop.Bounds.Contains([Windows.Forms.Cursor]::Position)) { Hide-Popup }
})

$ni.Add_MouseClick({
    param($s, $e)
    if ($e.Button -ne [Windows.Forms.MouseButtons]::Left) { return }
    if ($global:pm_pop.Visible) { Hide-Popup; return }
    if (([Environment]::TickCount - $global:pm_hiddenAt) -lt 400) { return }
    Show-Popup
})

# --- Pildora: aviso corto con el anillo y el titulo (sube, termina, falla) ---
$global:pm_pill.Add_Paint({
    param($s, $e)
    $e.Graphics.SmoothingMode = 'AntiAlias'
    $pen = New-Object Drawing.Pen($global:pm_line, 1)
    $gp = New-RoundPath ($s.Width - 1) ($s.Height - 1) 14
    $e.Graphics.DrawPath($pen, $gp)
    $pen.Dispose(); $gp.Dispose()
    $pl = $s.Tag
    if (-not $pl) { return }
    $g = $e.Graphics
    $g.TextRenderingHint = 'ClearTypeGridFit'
    Draw-Ring $g 14 11 44 $pl.pct $pl.tone $pl.icon
    $bt = New-Object Drawing.SolidBrush($global:pm_text)
    $bs = New-Object Drawing.SolidBrush($global:pm_sub)
    $g.DrawString([string]$pl.title, $global:pm_fTitle, $bt, (New-Object Drawing.RectangleF(68, 12, ($s.Width - 104), 20)), $global:pm_sf)
    $g.DrawString([string]$pl.sub, $global:pm_fSub, $bs, (New-Object Drawing.RectangleF(68, 34, ($s.Width - 104), 20)), $global:pm_sf)
    $bt.Dispose(); $bs.Dispose()
})
$global:pm_pill.Cursor = [Windows.Forms.Cursors]::Hand
$global:pm_pill.Add_Click({
    $pl = $global:pm_pill.Tag
    $global:pm_pillDismissed = [string]$pl.id
    $global:pm_pill.Hide()
    if ($pl -and $pl.action) { Send-TrayAction ([string]$pl.action) }
})
$pillClose = New-Object Windows.Forms.Label
$pillClose.Text = [string][char]0x2715; $pillClose.Font = New-Object Drawing.Font('Segoe UI', 9)
$pillClose.ForeColor = $global:pm_sub; $pillClose.BackColor = $global:pm_bg; $pillClose.TextAlign = 'MiddleCenter'; $pillClose.Cursor = [Windows.Forms.Cursors]::Hand
$pillClose.Location = New-Object Drawing.Point(312, 8); $pillClose.Size = New-Object Drawing.Size(22, 22)
$pillClose.Add_Click({
    $global:pm_pillDismissed = [string]$global:pm_pill.Tag.id
    $global:pm_pill.Hide()
})
$global:pm_pill.Controls.Add($pillClose)

function Place-Pill {
    $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $y = $wa.Bottom - $global:pm_pill.Height - 16
    if ($f.Visible) { $y = $f.Top - $global:pm_pill.Height - 8 }
    $global:pm_pill.Location = New-Object Drawing.Point(($wa.Right - $global:pm_pill.Width - 16), $y)
}

# Lo llama el auxiliar en cada vuelta del timer con el estado del icono ($t).
function Update-Modern($t) {
    $p = $t.popup
    $key = ''
    if ($p) { $key = ($p | ConvertTo-Json -Compress -Depth 6) }
    if ($key -ne $global:pm_key) {
        $global:pm_key = $key
        $global:pm_popup = $p
        if ($global:pm_pop.Visible) { if ($p) { Build-Popup $p } else { Hide-Popup } }
    }
    $pl = $t.pill
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (-not $pl) { $global:pm_pillDismissed = '' }
    $show = $pl -and ([string]$pl.id -ne $global:pm_pillDismissed) -and ((-not $pl.until) -or ($now -lt [double]$pl.until)) -and (-not $global:pm_pop.Visible)
    if ($show) {
        $pk = ($pl | ConvertTo-Json -Compress -Depth 4)
        if ($pk -ne $global:pm_pillKey) { $global:pm_pillKey = $pk; $global:pm_pill.Tag = $pl; $global:pm_pill.Invalidate() }
        Place-Pill
        if (-not $global:pm_pill.Visible) { $global:pm_pill.Show() }
    } elseif ($global:pm_pill.Visible) {
        $global:pm_pill.Hide()
    }
}
`;

// Panel flotante sin activar la app, en todos los Escritorios. El timer y los botones usan
// un objeto propio como target (JXA no pasa bloques a NSTimer de forma confiable).
const MAC_SCRIPT = String.raw`
ObjC.import('Cocoa');
const env = $.NSProcessInfo.processInfo.environment;
const path = env.objectForKey('PA_STATE').js;
const resp = env.objectForKey('PA_RESPONSE').js;
const trayPath = env.objectForKey('PA_TRAY').js;
const trayActionPath = env.objectForKey('PA_TRAY_ACTION').js;
const owner = env.objectForKey('PA_OWNER').js;
const logPath = env.objectForKey('PA_LOG').js;
const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

// Un error de acá adentro no se ve (el auxiliar corre sin terminal): queda en tray-helper.log, junto al estado del agente.
function logLine(msg) {
    try {
        const fm = $.NSFileManager.defaultManager;
        if (!fm.fileExistsAtPath($(logPath))) $('').writeToFileAtomicallyEncodingError($(logPath), true, $.NSUTF8StringEncoding, null);
        const fh = $.NSFileHandle.fileHandleForWritingAtPath($(logPath));
        fh.seekToEndOfFile;
        fh.writeData($(new Date().toISOString() + ' ' + msg + '\n').dataUsingEncoding($.NSUTF8StringEncoding));
        fh.closeFile;
    } catch (e) { /* sin log no pasa nada */ }
}
logLine('helper started (pid ' + $.NSProcessInfo.processInfo.processIdentifier + ')');
// Cada acción del usuario (click en el ícono, en una fila…) va envuelta: una excepción suelta dentro de un callback de
// Cocoa tira abajo todo el proceso, y con él el ícono de la barra.
function safe(name, fn) {
    return function () {
        try { return fn.apply(null, arguments); } catch (e) { logLine(name + ': ' + e + (e && e.line ? ' (línea ' + e.line + ')' : '')); }
    };
}
function isDark() {
    try { return String(ObjC.unwrap(app.effectiveAppearance.name)).indexOf('Dark') !== -1; } catch (e) { return false; }
}
/**
 * Pone un texto en (x, y, w) centrado en vertical dentro de una caja de alto h. El campo se ajusta a su propio alto: si
 * es más alto que el texto, dónde lo dibuja adentro depende de la versión de macOS y el texto quedaba corrido.
 */
function placeLabel(l, x, y, w, h) {
    l.frame = $.NSMakeRect(x, y, w, h);
    l.sizeToFit;
    const fh = l.frame.size.height;
    l.frame = $.NSMakeRect(x, Math.round(y + (h - fh) / 2), w, fh);
}

const W = 340, H = 100, M = 14;
// Con foto (la de la cámara al terminar una impresión) el panel crece IMG_H + IMG_GAP hacia abajo.
const IMG_H = 180, IMG_GAP = 10;
let curH = H;
// Siempre en la pantalla de la barra de menú (la primera de NSScreen.screens), no en la que
// tiene la ventana activa (mainScreen): con varios monitores, el aviso queda en un lugar fijo.
function menuBarRect() {
    const vf = $.NSScreen.screens.objectAtIndex(0).visibleFrame;
    return $.NSMakeRect(vf.origin.x + vf.size.width - W - 16, vf.origin.y + vf.size.height - curH - 12, W, curH);
}
const rect = menuBarRect();
const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(rect, $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel, $.NSBackingStoreBuffered, false);
panel.level = $.NSStatusWindowLevel;
panel.opaque = false;
panel.backgroundColor = $.NSColor.clearColor;
panel.hasShadow = true;
panel.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorStationary;

const bg = $.NSVisualEffectView.alloc.initWithFrame($.NSMakeRect(0, 0, W, H));
bg.material = $.NSVisualEffectMaterialPopover;
bg.state = $.NSVisualEffectStateActive;
bg.wantsLayer = true;
bg.layer.cornerRadius = 12;
bg.layer.masksToBounds = true;
panel.contentView = bg;

function label(y, h, font, color) {
    const l = $.NSTextField.labelWithString($(''));
    l.font = font;
    l.textColor = color;
    l.lineBreakMode = $.NSLineBreakByTruncatingMiddle;
    placeLabel(l, M, y, W - 2 * M, h);
    bg.addSubview(l);
    return l;
}
const appL = label(H - 24, 14, $.NSFont.systemFontOfSize(11), $.NSColor.secondaryLabelColor);
placeLabel(appL, M, H - 24, W - 2 * M - 22, 14); // lugar para la ✕
const titleL = label(H - 44, 18, $.NSFont.boldSystemFontOfSize(13), $.NSColor.labelColor);
const textL = label(H - 62, 16, $.NSFont.systemFontOfSize(12), $.NSColor.secondaryLabelColor);
// El texto del aviso se parte en renglones (hasta 5) y el panel crece hacia abajo, en vez de cortarlo con «…».
textL.lineBreakMode = $.NSLineBreakByWordWrapping;
textL.maximumNumberOfLines = 5;
textL.cell.wraps = true;
// Una barra nueva cada vez que cambia entre porcentaje e indeterminada: si se reusa la misma,
// AppKit (desde JXA) sigue animando la indeterminada aunque ya tenga porcentaje.
let bar = null;
function makeBar(indet) {
    if (bar) bar.removeFromSuperview;
    bar = $.NSProgressIndicator.alloc.initWithFrame($.NSMakeRect(M, 12, W - 2 * M, 12));
    bar.style = $.NSProgressIndicatorStyleBar;
    bar.minValue = 0;
    bar.maxValue = 100;
    bar.indeterminate = indet;
    bg.addSubview(bar);
    if (indet) bar.startAnimation(null);
}

let visible = false;
let indeterminate = null;
let prompt = null;
let dismissed = 0;
let shownAt = 0;
let kind = null;

function hide() {
    if (visible) { panel.orderOut(null); visible = false; }
}

ObjC.registerSubclass({
    name: 'PrismaPopupTicker',
    methods: {
        'tick:': { types: ['void', ['id']], implementation: safe('tick', function () { tick(); }) },
        // ✕: cerrarla antes de tiempo (en una pregunta cuenta como «Más tarde»).
        'closeClicked:': {
            types: ['void', ['id']],
            implementation: safe('closeClicked', function () {
                if (prompt && currentCloseAt === null) {
                    $(JSON.stringify({ id: prompt.id, action: 'dismiss' })).writeToFileAtomicallyEncodingError(resp, true, $.NSUTF8StringEncoding, null);
                } else if (kind && !prompt) {
                    // Una ventanita de un tipo (ej. el progreso de Drive): cerrarla con la X es un «no la quiero».
                    $(JSON.stringify({ id: String(Date.now()) + Math.random(), action: 'close-kind', kind: kind })).writeToFileAtomicallyEncodingError(resp, true, $.NSUTF8StringEncoding, null);
                }
                dismissed = shownAt;
                hide();
            }),
        },
        'pillClicked:': {
            types: ['void', ['id']],
            implementation: safe('pillClicked', function () {
                if (!pillData) return;
                sendTrayAction(pillData.action || 'print:' + pillData.printer);
                pillDismissed = pillData.id;
                hidePill();
            }),
        },
        'pillClosed:': {
            types: ['void', ['id']],
            implementation: safe('pillClosed', function () {
                if (pillData) pillDismissed = pillData.id;
                hidePill();
            }),
        },
        // Click en el ícono: el derecho abre el menú de siempre, el izquierdo el popup con las impresiones.
        'trayButton:': {
            types: ['void', ['id']],
            implementation: safe('trayButton', function () {
                const ev = $.NSApp.currentEvent;
                const right = !!ev && (Number(ev.type) === 4 || (Number(ev.modifierFlags) & 262144) !== 0);
                if (right) showTrayMenu();
                else togglePopup();
            }),
        },
        'popupRow:': {
            types: ['void', ['id']],
            implementation: safe('popupRow', function (sender) {
                const it = popupData && popupData.items[sender.tag];
                hidePopup();
                if (it) sendTrayAction(it.action);
            }),
        },
        'popupMonitor:': { types: ['void', ['id']], implementation: safe('popupMonitor', function () { hidePopup(); sendTrayAction('queue'); }) },
        'popupSettings:': { types: ['void', ['id']], implementation: safe('popupSettings', function () { hidePopup(); sendTrayAction('settings'); }) },
        // Mientras el popup está abierto: un click fuera de él (y fuera del ícono) lo cierra.
        'popupWatch:': {
            types: ['void', ['id']],
            implementation: safe('popupWatch', function () {
                if (!popupVisible) return;
                const m = $.NSEvent.mouseLocation;
                const within = (f) => m.x >= f.origin.x && m.x <= f.origin.x + f.size.width && m.y >= f.origin.y && m.y <= f.origin.y + f.size.height;
                hoverRow(within(popupPanel.frame) ? m : null);
                if (Number($.NSEvent.pressedMouseButtons) === 0) return;
                if (!within(popupPanel.frame) && !(statusItem && within(statusItem.button.window.frame))) hidePopup();
            }),
        },
        'trayClicked:': {
            types: ['void', ['id']],
            implementation: safe('trayClicked', function (sender) {
                const id = trayActions[sender.tag];
                if (id) sendTrayAction(id);
            }),
        },
        'clicked:': {
            types: ['void', ['id']],
            implementation: safe('clicked', function (sender) {
                const action = prompt && prompt.actions[sender.tag];
                if (!action) return;
                $(JSON.stringify({ id: prompt.id, action: action.id })).writeToFileAtomicallyEncodingError(resp, true, $.NSUTF8StringEncoding, null);
                dismissed = shownAt;
                hide();
            }),
        },
    },
});
const ticker = $.PrismaPopupTicker.alloc.init;

// Dos botones a la derecha: [1] [0] (la primera acción es la principal).
const closeBtn = $.NSButton.alloc.initWithFrame($.NSMakeRect(W - 30, H - 28, 22, 22));
closeBtn.bordered = false;
closeBtn.title = $('✕');
closeBtn.font = $.NSFont.systemFontOfSize(12);
closeBtn.contentTintColor = $.NSColor.secondaryLabelColor;
closeBtn.target = ticker;
closeBtn.action = 'closeClicked:';
bg.addSubview(closeBtn);
let currentCloseAt = null;

const imgV = $.NSImageView.alloc.initWithFrame($.NSMakeRect(M, 44, W - 2 * M, IMG_H));
imgV.imageScaling = $.NSImageScaleProportionallyUpOrDown;
imgV.wantsLayer = true;
imgV.layer.cornerRadius = 8;
imgV.layer.masksToBounds = true;
imgV.hidden = true;
bg.addSubview(imgV);
let imgPath = null;

// Anillo con el icono del aviso (terminó, falló, apagar…), a la derecha del título: la misma pieza que la píldora de una impresión.
const RING = 44;
const ringV = $.NSImageView.alloc.initWithFrame($.NSMakeRect(W - M - RING, 0, RING, RING));
ringV.hidden = true;
bg.addSubview(ringV);
let ringKey = '';
let ringOn = false;
function ringTone(tone) {
    return tone === 'error' ? 'red' : tone === 'success' ? 'green' : tone === 'warning' ? 'orange' : 'blue';
}
let textH = 16;
function measureText(w) {
    try {
        const sz = textL.cell.cellSizeForBounds($.NSMakeRect(0, 0, w, 1000));
        return Math.max(16, Math.min(80, Math.ceil(sz.height)));
    } catch (e) {
        const len = String(ObjC.unwrap(textL.stringValue)).length;
        return 16 + 15 * Math.min(4, Math.max(0, Math.ceil((len * 6.4) / w) - 1));
    }
}
function layoutHeader() {
    const textW = W - 2 * M - (ringOn ? RING + 8 : 0);
    placeLabel(appL, M, curH - 24, W - 2 * M - 22, 14);
    placeLabel(titleL, M, curH - 44, textW, 18);
    textL.frame = $.NSMakeRect(M, curH - 46 - textH, textW, textH);
    ringV.frame = $.NSMakeRect(W - M - RING, curH - 24 - RING + 4, RING, RING);
    ringV.hidden = !ringOn;
}

// Foto debajo del texto: el panel crece y lo de arriba (app, título, texto, ✕) sube; la barra
// y los botones quedan abajo, donde estaban.
function setImage(p) {
    if (p === imgPath) return;
    imgPath = p;
    let img = null;
    if (p) {
        const i = $.NSImage.alloc.initWithContentsOfFile($(p));
        if (i && !i.isNil()) img = i;
    }
    imgV.image = img || $();
    imgV.hidden = !img;
    applyHeight();
}

// Alto del panel: base + foto + los renglones de más del texto. Lo de abajo (barra, botones) no se mueve.
let layoutKey = '';
function applyHeight() {
    const nextH = measureText(W - 2 * M - (ringOn ? RING + 8 : 0));
    const nextCur = H + (imgPath && !imgV.hidden ? IMG_H + IMG_GAP : 0) + (nextH - 16);
    const key = nextH + '|' + nextCur + '|' + ringOn;
    if (key === layoutKey) return;
    layoutKey = key;
    textH = nextH;
    curH = nextCur;
    bg.frame = $.NSMakeRect(0, 0, W, curH);
    layoutHeader();
    closeBtn.frame = $.NSMakeRect(W - 30, curH - 28, 22, 22);
    if (visible) panel.setFrameDisplay(menuBarRect(), true);
}

const btns = [0, 1].map((i) => {
    const b = $.NSButton.alloc.initWithFrame($.NSMakeRect(W - M - 100 * (i + 1) - 8 * i, 6, 100, 30));
    b.bezelStyle = $.NSBezelStyleRounded;
    b.tag = i;
    b.target = ticker;
    b.action = 'clicked:';
    b.hidden = true;
    bg.addSubview(b);
    return b;
});

// --- Ícono en la barra de menú: el cubo del logo de Prisma, como imagen «template» (se
// adapta a claro/oscuro), con un punto si está subiendo o hay un problema. ---
let statusItem = null;
let trayKey = '';
let trayIconState = '';
let trayBadge = null;
let spin = 0;
let trayActions = []; // tag del NSMenuItem → id de la acción

function sendTrayAction(action) {
    $(JSON.stringify({ id: String(Date.now()) + Math.random(), action })).writeToFileAtomicallyEncodingError(trayActionPath, true, $.NSUTF8StringEncoding, null);
}

const iconCache = {}; // un NSImage por estado/cuadro

function trayImage(state, frame) {
    const cacheKey = state + '|' + frame;
    if (iconCache[cacheKey]) return iconCache[cacheKey];
    const S = 18;
    const img = $.NSImage.alloc.initWithSize($.NSMakeSize(S, S));
    img.lockFocus;
    // Isotipo de HexPrint: dos hexágonos de contorno y uno lleno en el centro.
    const hex = (r) => {
        const p = $.NSBezierPath.bezierPath;
        for (let i = 0; i < 6; i++) {
            const a = Math.PI / 2 + (i * Math.PI) / 3;
            const point = $.NSMakePoint(S / 2 + r * Math.cos(a), S / 2 + r * Math.sin(a));
            if (i === 0) p.moveToPoint(point);
            else p.lineToPoint(point);
        }
        p.closePath;
        return p;
    };
    $.NSColor.blackColor.setFill;
    hex(2.2).fill;
    $.NSColor.blackColor.setStroke;
    for (const r of [8.1, 5.1]) {
        const ring = hex(r);
        ring.lineWidth = 1.4;
        ring.lineJoinStyle = $.NSLineJoinStyleRound;
        ring.stroke;
    }
    if (state !== 'idle') {
        // Se borra la esquina antes de dibujar la marca, para que no se pise con las líneas del hexágono.
        $.NSGraphicsContext.currentContext.compositingOperation = $.NSCompositingOperationClear;
        $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(S - 9, -1, 10, 10)).fill;
        $.NSGraphicsContext.currentContext.compositingOperation = $.NSCompositingOperationSourceOver;
        $.NSColor.blackColor.setFill;
        if (state === 'paused') {
            // Pausa: dos barras.
            $.NSBezierPath.fillRect($.NSMakeRect(S - 7, 0.5, 2.4, 7));
            $.NSBezierPath.fillRect($.NSMakeRect(S - 3, 0.5, 2.4, 7));
        } else if (state === 'busy') {
            // Subiendo: un arco que gira (un cuadro por tick de 250 ms).
            $.NSColor.blackColor.setStroke;
            const arc = $.NSBezierPath.bezierPath;
            arc.lineWidth = 1.6;
            arc.lineCapStyle = $.NSLineCapStyleRound;
            arc.appendBezierPathWithArcWithCenterRadiusStartAngleEndAngle($.NSMakePoint(S - 3.5, 3.5), 2.8, -frame * 45, -frame * 45 + 270);
            arc.stroke;
        } else {
            $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(S - 7, 0, 7, 7)).fill;
        }
    }
    img.unlockFocus;
    img.template = true;
    iconCache[cacheKey] = img;
    return img;
}

// --- Avance de las impresiones: ícono con anillo y aviso en forma de píldora ---
function toneColor(tone) {
    if (tone === 'orange') return $.NSColor.systemOrangeColor;
    if (tone === 'red') return $.NSColor.systemRedColor;
    if (tone === 'green') return $.NSColor.systemGreenColor;
    if (tone === 'blue') return $.NSColor.systemBlueColor;
    if (tone === 'gray') return $.NSColor.systemGrayColor;
    return $.NSColor.systemYellowColor;
}

/**
 * Color del avance según el porcentaje: una impresión en curso (amarillo) se va poniendo verde a medida que le falta menos
 * (arranca el cambio a mitad de camino y llega a verde pleno casi al final). El resto de los tonos no cambia.
 */
function progressColor(tone, pct) {
    const base = toneColor(tone);
    if (tone !== 'yellow' || typeof pct !== 'number') return base;
    const t = Math.max(0, Math.min(1, (pct - 40) / 55));
    if (t <= 0) return base;
    try {
        return base.blendedColorWithFractionOfColor(t, $.NSColor.systemGreenColor) || base;
    } catch (e) {
        return base;
    }
}

/** SF Symbol pintado de un color, centrado en un cuadrado de lado size en (x, y). */
function drawSymbol(name, color, x, y, size) {
    let sym = null;
    try {
        // macOS 11+: en uno más viejo el método no existe y no hay símbolo que dibujar.
        sym = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription($(name), $());
    } catch (e) {
        return;
    }
    if (!sym || sym.isNil()) return;
    const real = sym.size;
    const k = size / Math.max(real.width, real.height);
    const w = real.width * k, h = real.height * k;
    const tinted = $.NSImage.alloc.initWithSize($.NSMakeSize(w, h));
    const box = $.NSMakeRect(0, 0, w, h);
    tinted.lockFocus;
    sym.drawInRectFromRectOperationFraction(box, $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
    color.set;
    $.NSRectFillUsingOperation(box, $.NSCompositingOperationSourceAtop);
    tinted.unlockFocus;
    tinted.drawInRectFromRectOperationFraction($.NSMakeRect(x + (size - w) / 2, y + (size - h) / 2, w, h), $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
}

function drawRing(cx, cy, radius, width, pct, color, track) {
    const base = $.NSBezierPath.bezierPathWithOvalInRect($.NSMakeRect(cx - radius, cy - radius, radius * 2, radius * 2));
    base.lineWidth = width;
    track.setStroke;
    base.stroke;
    if (pct <= 0) return;
    const arc = $.NSBezierPath.bezierPath;
    arc.appendBezierPathWithArcWithCenterRadiusStartAngleEndAngleClockwise($.NSMakePoint(cx, cy), radius, 90, 90 - 3.6 * Math.min(pct, 99.9), true);
    arc.lineWidth = width;
    arc.lineCapStyle = $.NSLineCapStyleRound;
    color.setStroke;
    arc.stroke;
}

/**
 * Texto centrado en (cx, cy) dentro de una imagen que se está dibujando (entre lockFocus y unlockFocus). Se mide y se
 * dibuja a mano, en vez de un campo de texto, porque la posición vertical del texto de un NSTextField cambia de una
 * versión de macOS a otra y el porcentaje quedaba corrido respecto del anillo.
 */
function drawCenteredText(text, cx, cy, font, color) {
    const str = $(text);
    const attrs = $.NSMutableDictionary.alloc.init;
    attrs.setObjectForKey(font, $.NSFontAttributeName);
    attrs.setObjectForKey(color, $.NSForegroundColorAttributeName);
    const size = str.sizeWithAttributes(attrs);
    str.drawAtPointWithAttributes($.NSMakePoint(Math.round(cx - size.width / 2), Math.round(cy - size.height / 2)), attrs);
}

function inkColor() {
    return isDark() ? $.NSColor.whiteColor : $.NSColor.blackColor;
}

/** Anillo de avance con el porcentaje (o un símbolo) al centro, como imagen lista para un NSImageView. */
function ringImage(size, pct, tone, icon, symbolSize) {
    const color = progressColor(tone, pct);
    const img = $.NSImage.alloc.initWithSize($.NSMakeSize(size, size));
    img.lockFocus;
    drawRing(size / 2, size / 2, size / 2 - 3, size > 40 ? 4 : 3.5, pct, color, $.NSColor.systemGrayColor.colorWithAlphaComponent(0.3));
    if (icon) drawSymbol(icon, color, size / 2 - symbolSize / 2, size / 2 - symbolSize / 2, symbolSize);
    else drawCenteredText(pct + '%', size / 2, size / 2, $.NSFont.boldSystemFontOfSize(size > 40 ? 12 : 10), inkColor());
    img.unlockFocus;

    return img;
}

const liveCache = {};
function liveImage(live, dark) {
    const key = live.symbol + '|' + live.tone + '|' + live.pct + '|' + dark;
    if (liveCache[key]) return liveCache[key];
    const ink = dark ? $.NSColor.whiteColor : $.NSColor.blackColor;
    const color = progressColor(live.tone, live.pct);
    const img = $.NSImage.alloc.initWithSize($.NSMakeSize(46, 20));
    img.lockFocus;
    const pill = $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0.5, 0.5, 45, 19), 9.5, 9.5);
    color.colorWithAlphaComponent(0.15).setFill;
    pill.fill;
    color.setStroke;
    pill.lineWidth = 1;
    pill.stroke;
    drawSymbol(live.symbol, ink, 7, 3.5, 13);
    drawRing(33, 10, 6, 2.4, live.pct, color, ink.colorWithAlphaComponent(0.22));
    img.unlockFocus;
    img.template = false;
    liveCache[key] = img;
    return img;
}

const PW = 380, PH = 64;
const pillPanel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, PW, PH), $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel, $.NSBackingStoreBuffered, false);
pillPanel.level = $.NSStatusWindowLevel;
pillPanel.opaque = false;
pillPanel.backgroundColor = $.NSColor.clearColor;
pillPanel.hasShadow = true;
pillPanel.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorStationary;
const pillBg = $.NSVisualEffectView.alloc.initWithFrame($.NSMakeRect(0, 0, PW, PH));
pillBg.material = $.NSVisualEffectMaterialPopover;
pillBg.state = $.NSVisualEffectStateActive;
pillBg.wantsLayer = true;
pillBg.layer.cornerRadius = PH / 2;
pillBg.layer.masksToBounds = true;
pillPanel.contentView = pillBg;
function pillText(x, y, w, h, font, color) {
    const l = $.NSTextField.labelWithString($(''));
    l.font = font;
    l.textColor = color;
    l.lineBreakMode = $.NSLineBreakByTruncatingTail;
    placeLabel(l, x, y, w, h);
    pillBg.addSubview(l);
    return l;
}
const pillThumb = $.NSImageView.alloc.initWithFrame($.NSMakeRect(14, 14, 36, 36));
pillBg.addSubview(pillThumb);
const pillTitle = pillText(60, 33, PW - 130, 17, $.NSFont.boldSystemFontOfSize(13), $.NSColor.labelColor);
const pillSub = pillText(60, 15, PW - 130, 16, $.NSFont.systemFontOfSize(12), $.NSColor.secondaryLabelColor);
const pillRing = $.NSImageView.alloc.initWithFrame($.NSMakeRect(PW - 56, 10, 44, 44));
pillBg.addSubview(pillRing);
function pillButton(frame, title, action) {
    const b = $.NSButton.alloc.initWithFrame(frame);
    b.bordered = false;
    b.title = $(title);
    b.target = ticker;
    b.action = action;
    pillBg.addSubview(b);
    return b;
}
pillButton($.NSMakeRect(0, 0, PW, PH), '', 'pillClicked:');
const pillClose = pillButton($.NSMakeRect(2, PH - 24, 18, 18), '✕', 'pillClosed:');
pillClose.font = $.NSFont.systemFontOfSize(10);
pillClose.contentTintColor = $.NSColor.secondaryLabelColor;

let pillData = null;
let pillKey = '';
let pillDismissed = '';
let pillVisible = false;

function hidePill() {
    if (pillVisible) { pillPanel.orderOut(null); pillVisible = false; }
}

function updatePill(p) {
    if (!p || p.id === pillDismissed || (p.until !== null && Date.now() >= p.until)) {
        hidePill();
        return;
    }
    pillData = p;
    const dark = isDark();
    const vf = $.NSScreen.screens.objectAtIndex(0).visibleFrame;
    // Debajo de la ventanita de siempre si está abierta, para no taparse.
    const top = vf.origin.y + vf.size.height - 10 - (visible ? curH + 12 : 0);
    pillPanel.setFrameDisplay($.NSMakeRect(vf.origin.x + vf.size.width - PW - 14, top - PH, PW, PH), true);
    // Se vuelve a dibujar cuando cambia algo de lo que se ve (una subida va cambiando su porcentaje con el mismo id).
    const key = [p.id, p.pct, p.tone, p.title, p.sub, p.icon, p.symbol, dark].join('|');
    if (key !== pillKey) {
        pillKey = key;
        pillTitle.stringValue = $(p.title);
        pillSub.stringValue = $(p.sub);
        const color = progressColor(p.tone, p.pct);
        const thumb = $.NSImage.alloc.initWithSize($.NSMakeSize(36, 36));
        thumb.lockFocus;
        color.colorWithAlphaComponent(0.16).setFill;
        $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect(0, 0, 36, 36), 9, 9).fill;
        drawSymbol(p.symbol || 'printer.fill', color, 8, 8, 20);
        thumb.unlockFocus;
        pillThumb.image = thumb;
        pillRing.image = ringImage(44, p.pct, p.tone, p.icon, 20);
        pillClose.hidden = p.until !== null;
    }
    if (!pillVisible) {
        pillPanel.orderFrontRegardless;
        pillVisible = true;
    }
}

// --- Popup del click izquierdo sobre el ícono: avance total y una tarjeta por impresión ---
const UW = 360, HEAD = 64, ROWH = 56, FOOT = 52;
const popupPanel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(0, 0, UW, 200), $.NSWindowStyleMaskBorderless | $.NSWindowStyleMaskNonactivatingPanel, $.NSBackingStoreBuffered, false);
popupPanel.level = $.NSPopUpMenuWindowLevel;
popupPanel.opaque = false;
popupPanel.backgroundColor = $.NSColor.clearColor;
popupPanel.hasShadow = true;
popupPanel.collectionBehavior = $.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorStationary;
const popupBg = $.NSVisualEffectView.alloc.initWithFrame($.NSMakeRect(0, 0, UW, 200));
popupBg.material = $.NSVisualEffectMaterialPopover;
popupBg.state = $.NSVisualEffectStateActive;
popupBg.wantsLayer = true;
popupBg.layer.cornerRadius = 14;
popupBg.layer.masksToBounds = true;
popupPanel.contentView = popupBg;

let popupData = null; // lo último que mandó el agente
let popupKey = ''; // lo que está dibujado
let popupVisible = false;
let popupTimer = null;
let trayMenu = null;

function popupLabel(x, y, w, h, text, font, color, center) {
    const l = $.NSTextField.labelWithString($(text));
    l.font = font;
    l.textColor = color;
    l.lineBreakMode = $.NSLineBreakByTruncatingTail;
    if (center) l.alignment = $.NSTextAlignmentCenter;
    placeLabel(l, x, y, w, h);
    popupBg.addSubview(l);
    return l;
}

function popupRing(x, y, size, pct, tone, icon) {
    const v = $.NSImageView.alloc.initWithFrame($.NSMakeRect(x, y, size, size));
    v.image = ringImage(size, pct, tone, icon, 14);
    popupBg.addSubview(v);
}

/** Foto de la placa (o del modelo) de una impresión, con las puntas redondeadas. */
function popupThumb(x, y, size, file) {
    const img = $.NSImage.alloc.initWithContentsOfFile($(file));
    if (!img || img.isNil()) return false;
    const v = $.NSImageView.alloc.initWithFrame($.NSMakeRect(x, y, size, size));
    v.image = img;
    v.imageScaling = $.NSImageScaleProportionallyUpOrDown;
    v.wantsLayer = true;
    v.layer.cornerRadius = 8;
    v.layer.masksToBounds = true;
    popupBg.addSubview(v);

    return true;
}

function popupButton(x, y, w, title, symbol, action, iconOnly = false) {
    const b = $.NSButton.alloc.initWithFrame($.NSMakeRect(x, y, w, 28));
    b.bezelStyle = 1;
    b.title = $(iconOnly ? '' : title);
    if (iconOnly) b.toolTip = $(title);
    const img = menuIcon(symbol);
    if (img) { b.image = img; b.imagePosition = iconOnly ? 1 : 2; }
    b.target = ticker;
    b.action = action;
    popupBg.addSubview(b);
}

let popupHover = null; // el resaltado de la fila bajo el mouse
let popupRows = []; // { top, bottom } de cada fila, en coordenadas del popup

function renderPopup(p) {
    const old = [];
    const n = popupBg.subviews.count;
    for (let i = 0; i < n; i++) old.push(popupBg.subviews.objectAtIndex(i));
    old.forEach((v) => v.removeFromSuperview);
    const rows = p.items.length;
    const H = HEAD + rows * ROWH + (p.moreLabel ? 20 : 0) + (rows ? 8 : 0) + FOOT;
    const textW = UW - 68 - 14;

    // El resaltado va primero: queda debajo de todo lo demás.
    // Un NSBox y no un layer con backgroundColor: asignar el CGColor de un color armado a mano (con alfa) tira abajo el proceso.
    popupHover = $.NSBox.alloc.initWithFrame($.NSMakeRect(6, 0, UW - 12, ROWH - 4));
    popupHover.boxType = $.NSBoxCustom;
    popupHover.borderType = $.NSNoBorder;
    popupHover.titlePosition = $.NSNoTitle;
    popupHover.cornerRadius = 8;
    popupHover.fillColor = $.NSColor.colorWithWhiteAlpha(isDark() ? 1 : 0, 0.08);
    popupHover.hidden = true;
    popupBg.addSubview(popupHover);
    popupRows = [];

    logLine('popup: header');
    popupRing(14, H - 10 - 44, 44, p.pct, p.tone, p.icon);
    popupLabel(68, H - 28, textW, 17, p.title, $.NSFont.boldSystemFontOfSize(13), $.NSColor.labelColor);
    popupLabel(68, H - 46, textW, 16, p.sub, $.NSFont.systemFontOfSize(12), $.NSColor.secondaryLabelColor);

    logLine('popup: header done');
    const arrow = menuIcon('arrow.up.right.square');
    p.items.forEach((it, i) => {
        const top = H - HEAD - i * ROWH;
        const mid = top - ROWH / 2;
        popupRows.push({ top, bottom: top - ROWH });
        // Con una sola impresión: su foto (el porcentaje ya está arriba). Con varias: el avance de cada una.
        if (!(it.thumb && popupThumb(14, mid - 20, 40, it.thumb))) popupRing(14, mid - 20, 40, it.pct, it.tone, it.icon);
        popupLabel(64, mid + 1, UW - 64 - 36, 17, it.title, $.NSFont.boldSystemFontOfSize(12), $.NSColor.labelColor);
        popupLabel(64, mid - 17, UW - 64 - 36, 16, it.sub, $.NSFont.systemFontOfSize(11), $.NSColor.secondaryLabelColor);
        if (arrow) {
            // Se ve que la fila se abre: un click lleva a la impresión (o a la bandeja, en una subida).
            const a = $.NSImageView.alloc.initWithFrame($.NSMakeRect(UW - 14 - 16, mid - 8, 16, 16));
            a.image = arrow;
            try { a.contentTintColor = $.NSColor.tertiaryLabelColor; } catch (e) { /* macOS < 10.14 */ }
            popupBg.addSubview(a);
        }
        const hit = $.NSButton.alloc.initWithFrame($.NSMakeRect(0, top - ROWH, UW, ROWH));
        hit.bordered = false;
        hit.title = $('');
        hit.tag = i;
        hit.target = ticker;
        hit.action = 'popupRow:';
        popupBg.addSubview(hit);
    });
    if (p.moreLabel) popupLabel(64, FOOT + 2, UW - 72, 16, p.moreLabel, $.NSFont.systemFontOfSize(11), $.NSColor.secondaryLabelColor);

    logLine('popup: rows done');
    // Un NSBox y no un layer con backgroundColor: el CGColor de un color del sistema (con alfa) mata el proceso en algunas Mac.
    const line = $.NSBox.alloc.initWithFrame($.NSMakeRect(14, FOOT - 2, UW - 28, 1));
    line.boxType = $.NSBoxCustom;
    line.borderType = $.NSNoBorder;
    line.titlePosition = $.NSNoTitle;
    line.fillColor = $.NSColor.separatorColor;
    popupBg.addSubview(line);
    popupButton(14, 12, 140, p.monitor, 'list.bullet', 'popupMonitor:');
    popupButton(UW - 14 - 34, 12, 34, p.settings, 'gearshape', 'popupSettings:', true);

    popupBg.frame = $.NSMakeRect(0, 0, UW, H);
    return H;
}

/** Resalta la fila que está bajo el mouse (m = posición en pantalla, o null si el mouse está fuera del popup). */
function hoverRow(m) {
    if (!popupHover) return;
    let hit = null;
    if (m) {
        const y = m.y - popupPanel.frame.origin.y;
        hit = popupRows.find((r) => y <= r.top && y > r.bottom) || null;
    }
    popupHover.hidden = !hit;
    if (hit) popupHover.frame = $.NSMakeRect(6, hit.bottom + 2, UW - 12, ROWH - 4);
}

function placePopup(h) {
    const win = statusItem.button.window;
    const f = win.frame;
    const scr = (win.screen && !win.screen.isNil() ? win.screen : $.NSScreen.screens.objectAtIndex(0)).visibleFrame;
    const x = Math.max(scr.origin.x + 8, Math.min(f.origin.x + f.size.width / 2 - UW / 2, scr.origin.x + scr.size.width - UW - 8));
    popupPanel.setFrameDisplay($.NSMakeRect(x, f.origin.y - h - 6, UW, h), true);
}

function showPopup() {
    if (!popupData || !statusItem) return;
    const key = JSON.stringify(popupData) + isDark();
    // Marcas antes y después de armar el popup: si el proceso cae justo ahí (SIGKILL no deja error), el log muestra hasta dónde llegó.
    if (key !== popupKey) logLine('popup: render start (' + popupData.items.length + ' rows)');
    const h = key === popupKey ? popupBg.frame.size.height : renderPopup(popupData);
    if (key !== popupKey) logLine('popup: render end');
    popupKey = key;
    placePopup(h);
    popupPanel.orderFrontRegardless;
    popupVisible = true;
    if (!popupTimer) popupTimer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.05, ticker, 'popupWatch:', $(), true);
}

function hidePopup() {
    if (popupVisible) { popupPanel.orderOut(null); popupVisible = false; }
    if (popupTimer) { popupTimer.invalidate; popupTimer = null; }
}

function togglePopup() {
    if (popupVisible) hidePopup();
    else showPopup();
}

/** Click derecho: el menú de siempre. Se engancha sólo un instante para no robarle el click izquierdo al popup. */
function showTrayMenu() {
    hidePopup();
    if (!trayMenu || !statusItem) return;
    statusItem.menu = trayMenu;
    statusItem.button.performClick($());
    statusItem.menu = $();
}

function updateTray(t, alive) {
    if (!alive) {
        if (statusItem) {
            $.NSStatusBar.systemStatusBar.removeStatusItem(statusItem);
            statusItem = null;
            hidePopup();
            trayMenu = null;
            trayKey = '';
            trayIconState = '';
            trayBadge = null;
        }
        return;
    }
    if (!statusItem) {
        statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
        // Sin menú pegado: el click izquierdo abre el popup y el derecho el menú (trayButton:).
        statusItem.button.target = ticker;
        statusItem.button.action = 'trayButton:';
        statusItem.button.sendActionOn(20); // soltar el click izquierdo (4) o el derecho (16)
    }
    popupData = t.popup || null;
    if (popupVisible) {
        if (popupData) showPopup();
        else hidePopup();
    }
    const state = t.icon || 'idle';
    // Con algo en curso (impresión o subida) el ícono es la píldora con el anillo; un problema
    // del agente (sin sesión, etc.) manda sobre eso.
    const live = state !== 'error' && t.live ? t.live : null;
    spin = state === 'busy' && !live ? (spin + 1) % 8 : 0;
    const dark = !!live && String(ObjC.unwrap(statusItem.button.effectiveAppearance.name)).indexOf('Dark') !== -1;
    const iconKey = live ? [live.symbol, live.tone, live.pct, dark].join('|') : state + '|' + spin;
    if (iconKey !== trayIconState) {
        statusItem.button.image = live ? liveImage(live, dark) : trayImage(state, spin);
        statusItem.button.imagePosition = $.NSImageLeft;
        trayIconState = iconKey;
    }
    // Notificaciones sin leer: el número al lado del ícono (como hacen otras apps de la barra).
    const badge = live ? live.label : t.badge > 0 ? (t.badge > 99 ? '99+' : String(t.badge)) : '';
    if (badge !== trayBadge) {
        statusItem.button.title = $(badge ? ' ' + badge : '');
        trayBadge = badge;
    }
    statusItem.button.toolTip = $(t.app + ' · ' + t.status);
    const key = JSON.stringify(t.menu);
    if (key === trayKey) return;
    trayKey = key;
    trayActions = [];
    const menu = $.NSMenu.alloc.init;
    menu.autoenablesItems = false;
    addTrayItems(menu, t.menu || []);
    trayMenu = menu;
}

/**
 * SF Symbol (macOS 11+) para un ítem del menú. La imagen del símbolo tal cual no se dibuja en
 * el menú de un ícono de la barra (probado: el ítem queda sin ícono), así que se pasa a un
 * bitmap y se marca template: así sí, y se adapta a claro/oscuro y a los ítems grisados.
 * null si el sistema no tiene el símbolo (o el método, en un macOS más viejo).
 */
const menuIcons = {};
function menuIcon(name) {
    if (name in menuIcons) return menuIcons[name];
    let img = null;
    try {
        // $() = nil: un null de JS llega como NSNull y Cocoa tira excepción.
        const sym = $.NSImage.imageWithSystemSymbolNameAccessibilityDescription($(name), $());
        if (sym && !sym.isNil()) {
            const size = sym.size;
            const rect = $.NSMakeRect(0, 0, size.width, size.height);
            img = $.NSImage.alloc.initWithSize(size);
            img.lockFocus;
            sym.drawInRectFromRectOperationFraction(rect, $.NSZeroRect, $.NSCompositingOperationSourceOver, 1.0);
            $.NSColor.blackColor.set;
            $.NSRectFillUsingOperation(rect, $.NSCompositingOperationSourceAtop);
            img.unlockFocus;
            img.template = true;
        }
    } catch (e) {
        img = null;
    }
    menuIcons[name] = img;
    return img;
}

function addTrayItems(menu, items) {
    items.forEach((it) => {
        if (it.separator) {
            menu.addItem($.NSMenuItem.separatorItem);
            return;
        }
        const actionable = it.id && !it.children;
        const mi = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($(it.label), actionable ? 'trayClicked:' : null, $(''));
        if (it.children) {
            const sub = $.NSMenu.alloc.init;
            sub.autoenablesItems = false;
            addTrayItems(sub, it.children);
            mi.submenu = sub;
        } else if (actionable) {
            mi.target = ticker;
            mi.tag = trayActions.length;
            trayActions.push(it.id);
        }
        if (it.sf) {
            const img = menuIcon(it.sf);
            if (img) mi.image = img;
        }
        // «bold» no se aplica en macOS: NSAttributedString no está expuesto en JXA (probado).
        if (it.disabled) mi.enabled = false;
        menu.addItem(mi);
    });
}

function readJson(file) {
    const raw = $.NSString.stringWithContentsOfFileEncodingError(file, $.NSUTF8StringEncoding, null);
    return raw && !raw.isNil() ? JSON.parse(raw.js) : null;
}

function tick() {
    const now = Date.now();
    let t = null;
    try { t = readJson(trayPath); } catch (e) { t = null; }
    const fresh = !!t && now - t.alive < 60000;
    // Otro agente (ej. el reiniciado tras actualizar) tiene su propio auxiliar: éste sobra.
    if (fresh && String(t.pid) !== owner) {
        app.terminate(null);
        return;
    }
    const trayAlive = fresh;
    // Un error armando el menú no puede tirar abajo el auxiliar (se iría el ícono y la ventanita).
    try {
        updateTray(t, trayAlive);
        updatePill(trayAlive ? t.pill : null);
    } catch (e) {
        logLine('tray: ' + e + (e && e.line ? ' (línea ' + e.line + ')' : ''));
    }

    let s = null;
    try {
        s = readJson(path);
    } catch (e) {
        return;
    }
    // Sin cambios en un minuto (salvo una pregunta abierta) y sin ícono vivo: el agente terminó o murió.
    const idle = !s || ((!s.prompt || s.closeAt !== null) && now - s.updated > 60000);
    if (idle && !trayAlive) {
        app.terminate(null);
        return;
    }
    if (idle) {
        hide();
        return;
    }
    if ((s.closeAt !== null && now >= s.closeAt) || s.updated <= dismissed) {
        hide();
        return;
    }
    shownAt = s.updated;
    kind = s.kind || null;
    prompt = s.prompt;
    currentCloseAt = s.closeAt;
    appL.stringValue = $(s.app);
    titleL.stringValue = $(s.title);
    textL.stringValue = $(s.text);
    titleL.textColor = s.tone === 'error' ? $.NSColor.systemRedColor : s.tone === 'success' ? $.NSColor.systemGreenColor : $.NSColor.labelColor;
    setImage(s.image || null);
    const wantRing = !!s.icon;
    const key = wantRing ? [s.icon, s.tone, isDark()].join('|') : '';
    if (key !== ringKey || wantRing !== ringOn) {
        ringKey = key;
        ringOn = wantRing;
        if (wantRing) ringV.image = ringImage(RING, 100, ringTone(s.tone), s.icon, 20);
    }
    applyHeight();
    btns.forEach((b, i) => {
        const a = prompt && prompt.actions[i];
        b.hidden = !a;
        if (a) b.title = $(a.label);
    });
    const indet = s.pct === null;
    if (indet !== indeterminate) {
        makeBar(indet);
        indeterminate = indet;
    }
    bar.hidden = !s.bar || !!prompt;
    if (!indet) bar.doubleValue = s.pct;
    if (!visible) {
        panel.setFrameDisplay(menuBarRect(), true); // por si se enchufó / cambió un monitor
        panel.orderFrontRegardless;
        visible = true;
    }
}

$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.25, ticker, 'tick:', $(), true);
tick();
app.run;
`;
