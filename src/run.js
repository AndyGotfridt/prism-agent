import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { ensureDir } from './fs-util.js';
import { homedir } from 'node:os';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { watch } from 'chokidar';
import { Api, ApiError } from './api.js';
import { getToken } from './keychain.js';
import { readLocalConfig } from './local-config.js';
import { LOG_MAX_BYTES, log, ownLogFile, rotateLog, warn } from './log.js';
import { readLogTail } from './log-tail.js';
import { listDays, readPrinterDay } from './printer-log.js';
import { notify, openUrl, setNoticeSink } from './notify.js';
import { RESPONSES_DIR, showNative } from './native-notify.js';
import { hideProgress, onKindClosed, popupAlive, showMessage, showProgress, startTray, stopTray, updateTray } from './progress-ui.js';
import { CHANNELS, readPrefs, updateChannel, writePrefs } from './prefs.js';
import { Bridge } from './bridge/bridge.js';
import { PrintStatus } from './print-status.js';
import { isInstalledLinux, refreshUnit, runningUnderSystemd, LINUX_LOG } from './systemd.js';
import { DEMO_ENABLED, runDemo } from './demo.js';
import { login, logout } from './login.js';
import { pickFile, pickFolder } from './folder-picker.js';
import { APP_TITLE, COMMAND, PROFILE } from './profile.js';
import { renameBinary } from './rename-binary.js';
import { selfCommand } from './runtime.js';
import { STATE_DIR, clearPid, otherAgentPid, writePid } from './state.js';
import { canSelfUpdate, askConfirm, askToUpdate, changeVerb, cleanupOldBinary, consumePending, installUpdate, isSnoozed, markPending, snooze, wantsChange } from './updater.js';
import { formatMb, remaining } from './format.js';
import { uploadFile, waitForAnalysis } from './uploader.js';
import { DriveSyncRunner } from './drive-sync.js';
import { ConfigUi } from './config-ui.js';
import { WelcomeUi } from './welcome-ui.js';
import { LOG_PATH as MAC_LOG, isInstalledMac, runningUnderLaunchd, setAutostartMac, stopServiceUntilLogin, writeLauncherApp } from './launchd.js';
import { WINDOWS_LOG, isInstalledWindows, refreshLauncherWindows, restartWindows, setAutostartWindows, writeStartMenuShortcut } from './windows-service.js';
import { AUTOSTART_SUPPORTED, autostartEnabled, setAutostart } from './autostart.js';
import { PRODUCT_NAME, VERSION, compareVersions } from './version.js';
import { onLanguageChange, t } from './i18n.js';

const UPLOADED_DIR = 'success';
const ERROR_DIR = 'error';
const AUTH_RETRY_MS = 60_000;
const COMMANDS_EVERY_MS = 10_000;
const SENDING_EVERY_MS = 2_000;
/** HEXPRINT_AGENT_BRIDGE_ONLY=1 (contenedor del puente): sólo puente; sin bandeja del slicer ni carpetas a Drive. */
const BRIDGE_ONLY = process.env.HEXPRINT_AGENT_BRIDGE_ONLY === '1';
const HOUR_MS = 60 * 60 * 1000;
const RECENT_FILE = join(STATE_DIR, 'recent.json');
const RECENT_MAX = 5;
const ALERTS_DIR = join(STATE_DIR, 'alerts');
const ALERT_IMAGES_KEEP = 10;
const THUMBS_DIR = join(STATE_DIR, 'print-thumbs');
const THUMBS_KEEP = 24;
/** En macOS las subidas se muestran como las impresiones (anillo en la barra, aviso en píldora, tarjeta en el popup). */
const UPLOAD_CARDS = process.platform === 'darwin';
/** Clave de la tarjeta de Drive entre las subidas (anillo del ícono, píldora y popup, como una impresión). */
const DRIVE_CARD = 'drive:sync';
const UPDATE_CARD = 'agent:update';
// Una respuesta a un aviso que no se pudo mandar (sin conexión) se reintenta hasta este tiempo.
const RESPONSE_MAX_AGE_MS = 10 * 60_000;
const RECENT_KEYS = { uploading: 'tray.recent_uploading', verifying: 'tray.recent_verifying', ready: 'tray.recent_ready', failed: 'tray.recent_failed', duplicate: 'tray.recent_duplicate', error: 'tray.recent_error' };
const recentLabel = (status) => (RECENT_KEYS[status] ? t(RECENT_KEYS[status]) : status);
const SEP = { separator: true };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `~`, `~/x` y `~\\x` (Windows) → ruta absoluta en la home. */
export function expandHome(path) {
    if (path === '~') return homedir();
    return /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path;
}

/**
 * `prisma-agent run`: el ciclo del agente. Es «tonto» a propósito: importa, sube y avisa;
 * todo el análisis vive en el server. La carpeta es la cola (sin base local): al arrancar
 * se procesa lo que haya quedado.
 */
export async function run() {
    const local = readLocalConfig();
    if (!local?.url) {
        throw new Error(`No hay sesión. Corré \`${COMMAND} login\` primero.`);
    }

    const other = otherAgentPid();
    if (other) {
        // Con launchd (KeepAlive) vuelve a intentar cada 30 s: toma la posta cuando el otro se cierra.
        warn(`Another agent is already running (PID ${other}); exiting`);
        process.exit(0);
    }
    writePid();

    keepLogSmall();
    migrateBinaryName(local.url);
    if (process.platform === 'win32') refreshLauncherWindows(local.url);
    ensureOpenShortcut();

    log(`HexPrint Agent ${VERSION} started (${local.url})${BRIDGE_ONLY ? ' · sólo puente' : ''}`);
    reportPendingUpdate();

    const agent = new Agent(local.url);
    // Ícono en la barra de menú / bandeja: arranca ya, aunque falte la sesión (lo dice ahí).
    startTray(agent.trayState(), (action) => agent.onTrayAction(action));
    await agent.start();
}

/**
 * Acceso para volver a abrirlo después de «Salir» («HexPrint Agent.app» en ~/Applications, o en el
 * menú Inicio de Windows). Lo crea `install`; acá, para los que instalaron antes de que
 * existiera y lo reciben con la actualización. Sólo el ejecutable instalado: corriendo desde el
 * código no tiene que dejar un acceso a Node.
 */
function ensureOpenShortcut() {
    if (!AUTOSTART_SUPPORTED || process.platform === 'linux') return; // sin acceso para abrirlo en Linux
    try {
        if (process.platform === 'win32') writeStartMenuShortcut();
        else writeLauncherApp();
    } catch (err) {
        warn(`Could not create the app shortcut: ${err.message}`);
    }
}

/**
 * Rotación del log del servicio: al arrancar y cada hora, si pasa de LOG_MAX_BYTES, el actual
 * va a `<log>.1` (se pisa el anterior) y se empieza de cero. En macOS el archivo es el que
 * abre launchd; en Windows, el que escribe el agente (log.js). En una terminal, nada que hacer.
 */
function keepLogSmall() {
    const path = ownLogFile() ?? (runningUnderLaunchd() ? MAC_LOG : null);
    if (!path) return;

    const check = () => {
        if (rotateLog(path)) log(`Log rotated (over ${LOG_MAX_BYTES / 1024 / 1024} MB; previous one in ${basename(path)}.1)`);
    };
    check();
    setInterval(check, HOUR_MS).unref();
}

/** Últimos subidos guardados (ver Agent.trackRecent). */
function loadRecent() {
    try {
        const list = JSON.parse(readFileSync(RECENT_FILE, 'utf8'));
        return Array.isArray(list) ? list.slice(0, RECENT_MAX) : [];
    } catch {
        return [];
    }
}

/** Instalado como `prisma-agent`: pasa a `hexprint-agent`. El servicio lo toma en su próximo arranque. */
function migrateBinaryName(url) {
    try {
        if (!renameBinary({ profile: PROFILE })) return;
        if (isInstalledMac()) setAutostartMac(true, url);
        else if (isInstalledWindows() && process.platform === 'win32') setAutostartWindows(true, url);
        else refreshUnit();
        log('Executable renamed to hexprint-agent');
    } catch (err) {
        // Sigue andando con el nombre anterior; se reintenta en el próximo arranque.
        warn(`Could not rename the executable: ${err.message}`);
    }
}

/** Si el agente arrancó después de actualizarse solo, avisa cómo salió (éxito o error). */
function reportPendingUpdate() {
    cleanupOldBinary();
    const pending = consumePending();
    if (!pending) return;

    if (VERSION === pending.to) {
        log(`Updated ${pending.from} → ${VERSION}`);
        if (compareVersions(pending.from, VERSION) > 0) {
            notify(`Volviste a la ${VERSION}`, 'Listo, ya está andando.', 'success');
        } else {
            notify(`Actualizado a la ${VERSION}`, 'Listo, ya está andando la versión nueva.', 'success');
        }
    } else {
        warn(`Update to ${pending.to} did not take; still on ${VERSION}`);
        notify(`No se pudo actualizar a la ${pending.to}`, `Sigue la ${VERSION}. Probá desde Mi perfil → HexPrint Agent.`, 'error');
    }
}

/** Hay dónde abrir un navegador (en Linux sin pantalla se sigue usando la terminal). */
function hasDisplay() {
    return process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

class Agent {
    constructor(baseUrl) {
        this.baseUrl = baseUrl;
        this.api = null;
        this.config = null;
        this.etag = null;
        this.watcher = null;
        this.watchKey = null;
        this.queue = [];
        this.queued = new Set();
        this.busy = false;
        this.blocked = null; // 'auth' | 'version' | 'subscription' | null
        this.picking = false;
        this.authNotified = false;
        this.update = null; // agent_update de /config
        this.updateCommands = null;
        this.updateChannels = ['stable']; // canales que ofrece el server (beta sólo si hay una versión beta)
        this.updateProgress = null; // { version, pct, detail } mientras se baja e instala (barra de la ventana local)
        this.updating = false;
        this.autoUpdate = false; // «Actualizar solo» (por puente, desde Prisma): instala sin preguntar
        this.lastUpdateRequest = null; // último «Actualizar ahora» atendido (marca de tiempo del server)
        this.uploadingName = null;
        this.me = null; // GET /me: usuario y dispositivo (para el menú del ícono)
        this.counts = { notifications: 0, inbox_pending: null }; // de GET /commands
        this.alertQueue = []; // avisos de escritorio del server, de a uno (ver enqueueAlerts)
        this.showingAlerts = false;
        this.trayStatus = t('tray.status_connecting');
        this.trayIcon = 'idle';
        this.paused = false;
        this.checkingUpdates = false;
        this.manual = new Set(); // subidos con «Subir un archivo…»: no se mueven ni se borran
        this.recent = loadRecent();
        // Carpetas locales → Drive (config.drive_syncs). Corre aparte de la bandeja del slicer.
        this.driveSyncText = null; // «Drive · X: subiendo y.jpg» mientras sincroniza (menú del ícono)
        this.driveSyncList = []; // sincronizaciones de esta computadora (GET /drive-syncs), para el submenú del ícono
        this.driveSyncListAt = 0;
        this.driveSyncDenied = false; // sin permiso de Drive (403): el submenú no aparece
        this.driveModule = true; // el taller tiene las carpetas a Drive (`modules` de /config; un server viejo no lo manda)
        // Bienvenida (dirección del taller, iniciar sesión o QR): se abre sola al arrancar sin sesión.
        this.welcomeUi = new WelcomeUi({
            info: () => ({
                url: this.baseUrl,
                connected: this.config !== null && this.blocked !== 'auth',
                user: this.me?.user?.name ?? null,
                folder: this.config?.watch_folder ?? null,
                drive: this.driveModule,
                autostart: autostartEnabled(),
                popup: readPrefs().drive_progress_popup !== false,
            }),
            onConnected: (url) => this.afterLogin(url),
            onOpenConfig: (tab) => this.openConfig(tab),
            onSetting: (key, value) => {
                if (key === 'autostart') {
                    setAutostart(value, this.baseUrl);
                } else {
                    writePrefs({ drive_progress_popup: value });
                    this.showDriveProgress();
                }
            },
        });
        // Pantalla local para dar de alta/ajustar carpetas sin abrir la web (se levanta al abrirla).
        this.configUi = new ConfigUi(() => this.api, {
            drive: () => this.driveModule,
            progress: () => this.driveSync.progress(),
            prefs: { get: readPrefs, set: writePrefs, onChange: () => this.showDriveProgress() },
            home: () => this.homeState(),
            action: (body) => this.configAction(body),
            logPath: () => {
                const path = ownLogFile() ?? (process.platform === 'win32' ? WINDOWS_LOG : process.platform === 'linux' ? LINUX_LOG : MAC_LOG);

                return existsSync(path) ? path : null;
            },
            onChange: () => {
                this.etag = null;
                this.refreshConfig().then(() => this.loadDriveSyncs(true));
            },
        });
        this.driveSyncPopup = false;
        onLanguageChange(() => this.refreshTray());
        if (UPLOAD_CARDS) {
            setNoticeSink((title, text, tone) => {
                const ms = this.printStatus.showNotice(title, text, tone);
                this.refreshTray();
                setTimeout(() => this.refreshTray(), ms + 500).unref?.();

                return ms;
            });
        }
        // Cerrarla con la X la oculta sólo hasta que termine esta sincronización, sin otro aviso.
        // Para no verla nunca está el interruptor de Ajustes (`drive_progress_popup`).
        this.driveSyncDismissed = false;
        onKindClosed('drive', () => {
            this.driveSyncDismissed = true;
            this.driveSyncPopup = false;
        });
        this.bridge = new Bridge(() => this.api); // puente con las impresoras de la LAN (si la web lo prende)
        this.printStatus = new PrintStatus(); // anillo y píldora del ícono (GET /commands)
        this.thumbRetry = new Map(); // thumb_key → cuándo volver a intentar bajar una foto que falló
        this.uploadTrayAt = 0;
        this.driveSyncRev = null; // revisión de las sincronizaciones que informa GET /commands
        this.driveSync = new DriveSyncRunner({
            api: () => this.api,
            isPaused: () => this.paused || this.blocked !== null,
            status: (text) => {
                const ended = this.driveSyncText !== null && text === null;
                this.driveSyncText = text;
                if (text === null) {
                    this.driveSummaryHidden = this.driveSyncDismissed;
                    this.driveSyncDismissed = false;
                }
                this.showDriveProgress();
                this.refreshTray();
                if (ended) this.loadDriveSyncs(true);
            },
            tick: () => {
                if (Date.now() - (this.driveTickAt ?? 0) < 500) return;
                this.driveTickAt = Date.now();
                this.showDriveProgress();
                this.refreshTray();
            },
            done: (result) => this.showDriveSummary(result),
        });
    }

    /** Resumen al terminar. Un archivo suelto que sube en segundos no lo amerita. */
    showDriveSummary({ uploaded = 0, downloaded = 0, failed = 0, since = null }) {
        const long = since !== null && Date.now() - since > 10_000;
        if (this.driveSummaryHidden || !readPrefs().drive_progress_popup || (uploaded + downloaded < 2 && failed === 0 && !(long && uploaded + downloaded > 0))) return;

        const parts = [
            uploaded > 0 ? `${uploaded} ${uploaded === 1 ? 'subido' : 'subidos'}` : null,
            downloaded > 0 ? `${downloaded} ${downloaded === 1 ? 'bajado' : 'bajados'}` : null,
            failed > 0 ? `${failed} con error (se reintenta solo)` : null,
        ].filter(Boolean);
        this.driveSyncPopup = false;
        // En macOS, lo bueno queda unos segundos en verde en la misma tarjeta; un error sigue siendo un aviso aparte.
        if (UPLOAD_CARDS && failed === 0) {
            this.finishDriveCard(t('drive.card_done'), parts.join(' · '));

            return;
        }
        showMessage(failed > 0 ? 'Drive: terminó con errores' : 'Drive al día', parts.join(' · '), failed > 0 ? 'error' : 'info');
    }

    /** La tarjeta de Drive termina en verde unos segundos con el resultado. */
    finishDriveCard(title, text) {
        this.printStatus.uploadProgress(DRIVE_CARD, { phase: 'drive', pct: 100, title, text, queued: 0 });
        this.printStatus.uploadEnd(DRIVE_CARD, true, Date.now(), { title, text });
        this.uploadTrayAt = Date.now();
        this.refreshTray();
    }

    /** Ventanita con el avance de Drive (suma de las carpetas que están sincronizando). */
    showDriveProgress() {
        const all = Object.values(this.driveSync.progress());
        if (this.driveSyncText === null || all.length === 0 || this.driveSyncDismissed || !readPrefs().drive_progress_popup) {
            if (this.driveSyncPopup) {
                if (UPLOAD_CARDS) this.endUploadCard(DRIVE_CARD);
                else hideProgress();
            }
            this.driveSyncPopup = false;

            return;
        }
        const sum = (k) => all.reduce((n, p) => n + (p[k] ?? 0), 0);
        const planned = sum('planned');
        const processed = sum('processed');
        const walking = all.some((p) => p.walking);
        const failed = sum('failed');
        const current = all.find((p) => p.current)?.current;
        this.driveSyncPopup = true;
        if (UPLOAD_CARDS) {
            // macOS: como una impresión: el anillo del ícono, la píldora y una tarjeta en el popup (sin ventanita aparte).
            if (planned === 0 && !walking) {
                this.finishDriveCard(t('drive.card_done'), t('drive.card_seen', { n: sum('seen') }));

                return;
            }
            const only = all.length === 1 ? all[0] : null;
            const pct = planned === 0 ? null : (only?.pct ?? Math.floor((processed / planned) * 100));
            const detail = only?.detail ? ` · ${only.detail}` : '';
            this.uploadCard(DRIVE_CARD, {
                phase: 'drive',
                pct,
                title: planned === 0 ? t('drive.card_checking') : t('drive.card_title'),
                // Revisando no es subir: sin flecha hacia arriba mientras no haya nada que transferir.
                symbol: 'arrow.triangle.2.circlepath.icloud',
                icon: pct === null ? 'arrow.triangle.2.circlepath' : null,
                text: planned === 0
                    ? (sum('seen') > 0 ? t('drive.card_seen', { n: sum('seen') }) : t('drive.card_looking'))
                    : `${processed} de ${planned}${walking ? '+' : ''} archivos${detail}${failed ? ` · ${failed} con error` : ''}${current ? ` · ${current}` : ''}`,
            });

            return;
        }
        if (planned === 0) {
            showProgress({ kind: 'drive', title: walking ? 'Drive: revisando carpetas…' : 'Drive: todo al día', text: `${sum('seen')} archivos vistos`, pct: null });

            return;
        }
        // Con una sola carpeta, el porcentaje y los megas son los suyos; con varias, por cantidad de archivos.
        const only = all.length === 1 ? all[0] : null;
        const pct = only?.pct ?? Math.floor((processed / planned) * 100);
        const detail = only?.detail ? ` · ${only.detail}` : '';
        showProgress({
            kind: 'drive',
            title: `Sincronizando con Drive - ${pct}%`,
            text: `${processed} de ${planned}${walking ? '+' : ''} archivos${detail}${failed ? ` · ${failed} con error` : ''}${current ? ` · ${current}` : ''}`,
            pct,
        });
    }

    async start() {
        // Primera config: si no hay token o es inválido, espera a que se haga login.
        // Si se inicia sesión desde el ícono, `wake()` corta la espera.
        let welcomed = false;
        while (!(await this.refreshConfig())) {
            if (!welcomed && this.blocked === 'auth' && hasDisplay()) {
                welcomed = true;
                this.openWelcome();
            }
            await new Promise((resolve) => {
                this.wake = resolve;
                setTimeout(resolve, AUTH_RETRY_MS);
            });
        }

        const loop = async () => {
            for (;;) {
                await sleep(this.blocked ? AUTH_RETRY_MS : (this.config?.config_poll_seconds ?? 300) * 1000);
                await this.refreshConfig();
            }
        };
        loop();
        this.commandsLoop();

        const stop = async () => {
            log('Stopping');
            stopTray();
            await this.watcher?.close();
            this.bridge.stop('el agente se detiene');
            await this.driveSync.stopAll();
            clearPid();
            process.exit(0);
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
    }

    /** Relee /config (con ETag). Devuelve true si el agente puede trabajar. */
    async refreshConfig() {
        const token = await getToken(this.baseUrl);
        if (!token) {
            this.block('auth', `No hay sesión. Iniciala desde el ícono de HexPrint o con \`${COMMAND} login\`.`, 'Not logged in; paused until login');
            return false;
        }

        this.api = new Api(this.baseUrl, token);

        let res;
        try {
            res = await this.api.get('/config', { headers: this.etag && !this.blocked ? { 'If-None-Match': this.etag } : {} });
        } catch (err) {
            if (err instanceof ApiError && err.status === 401) {
                this.block('auth', `Debe iniciar sesión para continuar`, 'Session expired or revoked (401); paused until login');
                return false;
            }
            // Suscripción vencida, pago revertido o cuenta cerrada: el servidor responde 402 con un código.
            if (err instanceof ApiError && err.status === 402) {
                this.blockForSubscription(err);
                return false;
            }
            warn(`Could not load config: ${err.message}`);
            return this.config !== null && !this.blocked;
        }

        const wasBlocked = this.blocked;

        if (res.status !== 304) {
            this.etag = res.headers.get('etag');
            const { config, min_agent_version: minVersion, agent_blocked: withdrawn } = res.data;
            this.update = res.data.agent_update ?? (res.data.latest_agent_version ? { version: res.data.latest_agent_version, files: {} } : null);
            this.updateCommands = res.data.update_commands;
            this.updateChannels = Array.isArray(res.data.update_channels) ? res.data.update_channels : ['stable'];

            // Versión retirada desde Administración → Prisma Agent → Versiones: no sube nada y
            // cambia a la objetivo sin preguntar (también si es una anterior).
            if (withdrawn === true) {
                const target = this.update?.version;
                this.block('version', `Esta versión (${VERSION}) fue retirada${target ? `: cambiando a la ${target}` : ''}. No se sube nada hasta entonces.`, `Version ${VERSION} was withdrawn; paused until it changes to ${target ?? 'the target version'}`);
                this.maybeUpdate(true);
                return false;
            }
            if (compareVersions(VERSION, minVersion) < 0) {
                this.block('version', `Hay que actualizar HexPrint Agent (${VERSION} → ${minVersion} o más nueva). No se sube nada hasta entonces.`, `Version ${VERSION} is below the minimum ${minVersion}; paused until updated`);
                this.maybeUpdate(true);
                return false;
            }

            this.config = config;
            this.inboxUrl = res.data.inbox_url;
            this.driveModule = res.data.modules?.agent_drive_sync !== false;
            this.loadMe();
        }

        // En cada ciclo (también con 304): así un «Más tarde» vuelve a preguntar al vencer.
        this.maybeUpdate(false);

        this.blocked = null;
        this.authNotified = false;
        this.refreshTray();

        // Cambió la carpeta o cómo se vigila, o se recuperó la sesión: reiniciar el watcher
        // (al arrancar procesa lo que haya quedado en la carpeta).
        const key = JSON.stringify([this.config.watch_folder, this.config.recursive, this.config.stable_ms, this.config.extensions]);
        if (key !== this.watchKey || wasBlocked) {
            await this.startWatcher();
            this.watchKey = key;
        }

        // Carpetas → Drive: sólo reinicia las que cambiaron.
        if (!BRIDGE_ONLY) await this.driveSync.configure(this.driveModule ? (this.config.drive_syncs ?? []) : []);

        return true;
    }

    /**
     * Pedidos de la web (hoy: «Elegir…» carpeta en Mi perfil). Sondeo liviano cada 10 s; el
     * diálogo nativo se abre acá porque el navegador no puede dar la ruta absoluta.
     */
    async commandsLoop() {
        // La primera vuelta sin esperar: los contadores del ícono aparecen apenas arranca.
        for (let first = true; ; first = false) {
            if (!first) await sleep(this.printStatus.sends.length > 0 ? SENDING_EVERY_MS : COMMANDS_EVERY_MS); // mientras se envía una impresión, se mira más seguido
            if (this.blocked || this.picking) continue;

            let pick;
            let demo;
            let counts;
            let autostart;
            let sendLog;
            let alerts;
            let driveSync;
            let bridge;
            let updateCommand;
            let prints;
            let sends;
            try {
                ({ data: { pick_folder: pick, demo, counts, autostart, send_log: sendLog, alerts, drive_sync: driveSync, bridge, update: updateCommand, prints, sends } } = await this.api.get('/commands'));
            } catch (err) {
                if (err instanceof ApiError && err.status === 402) this.blockForSubscription(err);
                this.printStatus.clear();
                this.refreshTray();
                continue; // Red caída: lo reintenta en el próximo sondeo.
            }
            await this.bridge.sync(bridge);
            if (!BRIDGE_ONLY) {
                const before = JSON.stringify(this.printState());
                if (!this.demoRunning) this.printStatus.update(prints); // la demo de impresiones maneja ese estado ella sola
                this.printStatus.updateSends(sends);
                // La foto de la placa para el popup (sólo macOS): se baja una vez por impresión.
                const thumbs = await this.syncPrintThumbs(prints);
                if (thumbs || JSON.stringify(this.printState()) !== before) this.refreshTray();
            }
            this.handleUpdateCommand(updateCommand);
            // Contenedor del puente: sólo puente (y actualizar/ver log). Nada de carpetas, avisos de escritorio ni selector.
            if (BRIDGE_ONLY) {
                pick = undefined;
                demo = undefined;
                counts = undefined;
                autostart = undefined;
                alerts = undefined;
                driveSync = undefined;
            }
            // Carpetas → Drive: si cambió el conjunto en la web, se relee /config sin esperar los 5 min;
            // y «Sincronizar ahora» pedidos desde Mi perfil.
            if (driveSync) {
                if (driveSync.rev !== this.driveSyncRev) {
                    this.driveSyncRev = driveSync.rev;
                    this.etag = null;
                    await this.refreshConfig();
                    this.loadDriveSyncs(true);
                } else {
                    this.loadDriveSyncs();
                }
                for (const id of driveSync.scan ?? []) this.driveSync.requestScan(id);
            }
            // «Iniciar con la computadora» desde Mi perfil. El server lo repite hasta que el
            // header X-Agent-Autostart del próximo sondeo informa el estado pedido.
            if (typeof autostart === 'boolean') {
                try {
                    setAutostart(autostart, this.baseUrl);
                    log(autostart ? 'Autostart enabled from the web' : 'Autostart disabled from the web');
                } catch (err) {
                    warn(`Could not change autostart: ${err.message}`);
                }
            }
            if (counts && JSON.stringify(counts) !== JSON.stringify(this.counts)) {
                this.counts = counts;
                this.refreshTray();
            }
            // Avisos de escritorio (terminó/falló una impresión, con la foto de la cámara).
            if (Array.isArray(alerts) && alerts.length > 0) this.enqueueAlerts(alerts);
            // Respuestas a botones `api` que el ayudante dejó mientras no escuchábamos (o falló el envío).
            this.drainAlertResponses();
            // «Probar» desde Mi perfil: la ventanita con un escenario de prueba (no sube nada).
            if (demo && DEMO_ENABLED && !this.demoRunning) {
                this.demoRunning = true;
                runDemo(demo, {
                    inboxUrl: this.inboxUrl,
                    ctx: { printStatus: this.printStatus, refresh: () => this.refreshTray() },
                    tray: { set: (status, icon) => this.setTrayStatus(status, icon), restore: () => this.refreshTray() },
                })
                    .catch((err) => warn(`Demo failed: ${err.message}`))
                    .finally(() => { this.demoRunning = false; });
            }
            // «Ver log» desde la web: se manda la cola del archivo de log de este equipo.
            if (sendLog) await this.sendLog(sendLog.tail_bytes, sendLog);
            if (!pick) continue;

            this.picking = true;
            try {
                log('Folder picker requested from the web');
                const current = pick.current ? resolve(expandHome(pick.current)) : this.folder();
                let path = null;
                let error = null;
                try {
                    path = await pickFolder(current, { timeoutMs: (pick.timeout_seconds ?? 180) * 1000 });
                } catch (err) {
                    error = err.message;
                }
                await this.api.post('/folder', { path, error, purpose: pick.purpose ?? null });
                log(path ? `Folder picked: ${path}` : error ? `Folder picker failed: ${error}` : 'Folder picker cancelled');
                if (path) {
                    this.etag = null; // forzar relectura: cambió la carpeta del dispositivo
                    await this.refreshConfig();
                }
            } catch (err) {
                warn(`Folder picker failed: ${err.message}`);
            } finally {
                this.picking = false;
            }
        }
    }

    /**
     * `update` de /commands: `auto` (instalar solo, sin preguntar) y `now` («Actualizar ahora» desde Prisma, una
     * marca de tiempo que se atiende una sola vez). Sin await: la descarga puede tardar y el sondeo sigue.
     */
    handleUpdateCommand(command) {
        this.autoUpdate = command?.auto === true;
        const request = typeof command?.now === 'string' ? command.now : null;

        if (request && request !== this.lastUpdateRequest) {
            this.lastUpdateRequest = request;
            log('Update requested from the web');
            this.etag = null;
            this.refreshConfig().then(() => this.maybeUpdate(true, { force: true })).catch((err) => warn(`Update request failed: ${err.message}`));
        } else if (this.autoUpdate && wantsChange(this.update) && !this.updating) {
            this.maybeUpdate(false).catch((err) => warn(`Auto update failed: ${err.message}`));
        }
    }

    /**
     * Hay que cambiar de versión (wantsChange). Si es más nueva y no es obligatoria, pregunta
     * (diálogo nativo) y, si dicen que sí, se actualiza y se reinicia cuando no está subiendo
     * nada; «Más tarde» (o no contestar) vuelve a preguntar al día siguiente. Obligatoria
     * (`required`: por debajo de la mínima o versión retirada; o `mandatory` del server: revertir
     * o versión marcada obligatoria) cambia sin preguntar, apenas no esté subiendo nada. Sin
     * auto-actualización (instalado desde el repo) sólo avisa.
     * No se awaitea: el diálogo puede quedar abierto minutos y el agente sigue trabajando.
     */
    async maybeUpdate(required, { force = false } = {}) {
        const latest = this.update?.version;
        if (!wantsChange(this.update) || this.updating) return;

        if (!canSelfUpdate()) {
            this.notifyManualUpdate(latest);
            return;
        }
        const mandatory = required || this.update.mandatory === true || this.autoUpdate;
        if (isSnoozed(latest, { onlyFailed: mandatory }) && !force) return;
        // Se pregunta con el agente quieto: subiendo, la ventanita está mostrando el progreso.
        if (!mandatory && (this.busy || this.queue.length > 0 || this.picking || this.bridge.printingNow().length > 0)) return;

        this.updating = true;
        try {
            if (mandatory) {
                log(`Mandatory change ${VERSION} → ${latest} (${this.update.reason ?? 'required'})`);
            } else {
                if (UPLOAD_CARDS && !force) {
                    // macOS: la píldora del ícono avisa y, al tocarla, actualiza; no frena nada ni abre otra ventana.
                    this.printStatus.showUpdateAvailable(latest);
                    snooze(latest, 24 * HOUR_MS);
                    log(`Update to ${latest} announced in the pill`);
                    this.refreshTray();
                    return;
                }
                const yes = UPLOAD_CARDS || await askToUpdate({
                    headline: `Hay una versión nueva (${latest})`,
                    message: '¿La instalo ahora? Tarda menos de un minuto.',
                });
                if (!yes) {
                    snooze(latest, 24 * HOUR_MS);
                    log(`Update to ${latest} postponed`);
                    return;
                }
            }

            await this.applyUpdate(latest);
        } finally {
            this.updating = false;
        }
    }

    /** El avance de la actualización: en macOS, como una subida (anillo, píldora y tarjeta); en el resto, la ventanita de siempre. */
    showUpdate(verb, latest, pct, text, force = false) {
        if (UPLOAD_CARDS) {
            this.printStatus.card = null; // el «hay una versión nueva» ya cumplió
            this.uploadCard(UPDATE_CARD, { phase: 'update', pct, title: `${verb} ${latest}`, text, symbol: 'arrow.down.circle', icon: 'arrow.down', action: 'settings' }, { force });

            return;
        }
        showProgress({ title: pct === null ? `${verb} ${latest}…` : `${verb} ${latest} - ${Math.floor(pct)}%`, text, pct }, { force });
    }

    /** Baja, verifica e instala `latest` y reinicia (espera a que no se esté subiendo nada). */
    async applyUpdate(latest) {
        const verb = changeVerb(latest);
        try {
            // Nunca se reinicia el agente en medio de una impresión: el puente es quien reporta, avisa y cierra los trabajos. Se espera
            // a que todas las impresoras de este puente estén libres (puede ser horas); la actualización queda lista para después.
            let waitedLogAt = 0;
            while (this.busy || this.queue.length > 0 || this.picking || this.bridge.printingNow().length > 0) {
                const printing = this.bridge.printingNow();
                if (printing.length > 0 && Date.now() - waitedLogAt > 10 * 60_000) {
                    waitedLogAt = Date.now();
                    log(`Update to ${latest} on hold: printing on ${printing.join(', ')}`);
                }
                await sleep(5000);
            }

            log(`Updating to ${latest}`);
            this.updateProgress = { version: latest, pct: null, detail: 'Bajando la versión nueva' };
            this.setTrayStatus(`${verb} la ${latest}…`, 'busy');
            this.showUpdate(verb, latest, null, 'Bajando la versión nueva', true);
            const started = Date.now();
            let lastTrayPct = -1;
            await installUpdate(this.update, {
                onProgress: (received, total) => {
                    this.updateProgress = total
                        ? { version: latest, pct: Math.min(100, Math.floor((received / total) * 100)), detail: `${formatMb(received)} de ${formatMb(total)}${remaining(started, received, total)}` }
                        : { version: latest, pct: null, detail: `Bajando · ${formatMb(received)}` };
                    if (!total) {
                        this.showUpdate(verb, latest, null, `Bajando · ${formatMb(received)}`);
                        return;
                    }
                    const pct = Math.min(100, (received / total) * 100);
                    this.showUpdate(verb, latest, pct, `${formatMb(received)} de ${formatMb(total)}${remaining(started, received, total)}`);
                    // El menú del ícono se rearma entero: alcanza con cada 10 %.
                    if (Math.floor(pct / 10) !== lastTrayPct) {
                        lastTrayPct = Math.floor(pct / 10);
                        this.setTrayStatus(`${verb} la ${latest} - ${Math.floor(pct)}%`, 'busy');
                    }
                },
                onVerify: () => {
                    this.updateProgress = { version: latest, pct: 100, detail: 'Verificando la descarga' };
                    this.showUpdate(verb, latest, null, 'Verificando la descarga', true);
                },
            });
            this.updateProgress = { version: latest, pct: 100, detail: 'Reiniciando' };
            this.showUpdate(verb, latest, null, 'Reiniciando', true);
            markPending(VERSION, latest);
            await this.restartAfterUpdate(latest);
        } catch (err) {
            this.updateProgress = null;
            this.endUploadCard(UPDATE_CARD);
            warn(`Update to ${latest} failed: ${err.message}`);
            notify(`No se pudo actualizar a la ${latest}`, `${err.message}. Vuelvo a intentar en una hora.`, 'error');
            snooze(latest, HOUR_MS, 'failed');
            this.refreshTray();
        }
    }

    /**
     * Arranca el ejecutable nuevo. Instalado como servicio: macOS lo relanza solo al salir
     * (KeepAlive de launchd); en Windows se vuelve a lanzar el .vbs de la carpeta Inicio. El
     * agente nuevo avisa al arrancar (reportPendingUpdate). Corriendo a mano, hay que reiniciarlo.
     */
    async restartAfterUpdate(latest) {
        // runningUnderLaunchd: con el inicio automático apagado desde Mi perfil no hay plist,
        // pero el servicio sigue cargado hasta cerrar sesión y KeepAlive lo relanza igual.
        // Contenedor del puente: no hay quién lo relance, salvo Docker (`restart: unless-stopped`) al terminar el proceso.
        const container = BRIDGE_ONLY && existsSync('/.dockerenv');
        const service = container || process.platform === 'win32' || isInstalledMac() || runningUnderLaunchd() || isInstalledLinux() || runningUnderSystemd();
        if (!service) {
            log(`Actualizado a ${latest}: reiniciá \`${COMMAND} run\` para usarla.`);
            notify(`Se bajó la ${latest}`, 'Reiniciá el agente para usarla.');
            return;
        }

        await this.watcher?.close();
            this.bridge.stop('el agente se detiene');
            await this.driveSync.stopAll();
        if (process.platform === 'win32' && !restartWindows()) {
            log(`Actualizado a ${latest}: reiniciá \`${COMMAND} run\` para usarla.`);
            notify(`Se bajó la ${latest}`, 'Reiniciá el agente para usarla.');
            await this.startWatcher();
            return;
        }

        log('Restarting into the new version');
        stopTray();
        process.exit(0);
    }

    /** Sin auto-actualización: avisa una vez por versión con el comando para actualizar. */
    notifyManualUpdate(latest) {
        if (this.updateNotified === latest) return;
        this.updateNotified = latest;
        const command = process.platform === 'win32' ? this.updateCommands?.windows : process.platform === 'linux' ? this.updateCommands?.linux : this.updateCommands?.mac;
        warn(`New version available: ${VERSION} → ${latest}${command ? ` (update with: ${command})` : ''}`);
        if (this.config?.notify_desktop ?? true) {
            notify(`Hay una versión nueva (${latest})`, 'Actualizalo desde Mi perfil → HexPrint Agent.');
        }
    }

    /** @param {string} message  aviso para el usuario (español) · @param {string} logText  para el log (inglés) */
    block(reason, message, logText) {
        if (this.blocked !== reason || !this.authNotified) {
            warn(logText);
            // Sin sesión, el aviso trae el botón para iniciarla (la pregunta sale igual con los avisos apagados).
            const action = reason === 'auth' ? { label: 'Iniciar sesión', run: () => this.loginFromTray() } : null;
            if (action || (this.config?.notify_desktop ?? true)) notify(APP_TITLE, message, 'error', action);
            this.authNotified = true;
        }
        this.blocked = reason;
        if (reason === 'auth') this.me = null;
        this.refreshTray();
    }

    /**
     * El servidor cortó el acceso de la empresa (HTTP 402): suscripción vencida, pago revertido o cuenta cerrada.
     * El agente se pausa y avisa con el motivo; reintenta solo (como sin sesión) y retoma cuando vuelve el acceso.
     */
    blockForSubscription(err) {
        const code = err.body?.code;
        const message = {
            subscription_suspended: 'La suscripción del taller está vencida. Quien lo administra puede reactivarla desde Mi suscripción en la web. No se sube nada hasta entonces.',
            payment_disputed: 'Un pago fue revertido y el taller está en pausa. Quien lo administra puede ver cómo resolverlo desde Mi suscripción en la web.',
            account_closing: 'La cuenta del taller está cerrada. Los datos se pueden descargar desde Mi suscripción en la web.',
        }[code] ?? 'El acceso del taller está en pausa. Revisá Mi suscripción en la web.';
        this.subscriptionCode = code ?? null;
        this.block('subscription', message, `Account access cut by the server (402 ${code ?? 'unknown'}); paused until it is restored`);
    }

    /** Usuario y dispositivo de esta sesión, para el menú del ícono. */
    async loadMe() {
        try {
            const { data } = await this.api.get('/me');
            this.me = data;
            this.refreshTray();
        } catch {
            // Sin /me el menú no muestra la cuenta; se reintenta con el próximo cambio de config.
        }
    }

    // --- Ícono en la barra de menú / bandeja ---------------------------------------------

    /** Anillo, píldora y bloque del menú. Sin impresiones, el anillo muestra la subida a Drive. */
    printState() {
        if (this.blocked) return { live: null, pill: null, prints: [] };
        let live = this.printStatus.live();
        if (!live && this.driveSyncText) {
            const all = Object.values(this.driveSync.progress()).filter((p) => p.pct !== null);
            if (all.length > 0) {
                const pct = Math.floor(all.reduce((n, p) => n + p.pct, 0) / all.length);
                live = { symbol: 'icloud.and.arrow.up', tone: 'blue', pct, label: `${pct}%` };
            }
        }

        return { live, pill: this.printStatus.pill(), prints: this.printStatus.menu() };
    }

    /** Quién está conectado, para el pie del popup: nombre, iniciales y «taller · computadora». */
    popupUser() {
        const name = this.me?.user?.name;
        if (!name) return null;
        const initials = name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
        let host = '';
        try { host = new URL(this.baseUrl).host; } catch { /* sin URL */ }

        return { name, initials, sub: [host, this.me?.device?.name].filter(Boolean).join(' · ') };
    }

    /** Estado completo del ícono (lo que lee el auxiliar): tooltip, ícono, número y menú. */
    trayState() {
        return {
            status: this.trayStatus,
            icon: this.trayIcon,
            badge: this.blocked === 'auth' ? 0 : this.counts?.notifications ?? 0,
            default: this.blocked === 'auth' ? 'login' : 'open_inbox',
            menu: this.trayMenu(),
            live: this.printState().live,
            pill: this.printState().pill,
            popup: this.blocked ? null : { ...this.printStatus.popup(), user: this.popupUser() }, // click izquierdo sobre el ícono (macOS)
        };
    }

    /**
     * El menú, por bloques: quién y en qué estado (y «Actualizar» si hay versión nueva) ·
     * Prisma (Por importar, notificaciones, últimos subidos) · esta computadora (subir,
     * carpeta, pausar) · Ajustes (lo de soporte, en un submenú) y Salir.
     */
    trayMenu() {
        const user = this.me?.user;
        const device = this.me?.device?.name;
        const header = [
            { label: user?.name ?? new URL(this.baseUrl).host, disabled: true, bold: true },
            { label: device && !this.blocked ? `${this.trayStatus} · ${device}` : this.trayStatus, disabled: true },
        ];
        const latest = this.update?.version;
        const hasUpdate = wantsChange(this.update);
        const updateLabel = `${compareVersions(VERSION, latest ?? VERSION) > 0 ? t('tray.go_back') : t('tray.update_to')} v${latest}`;
        const settings = {
            label: t('tray.settings'),
            icon: 'settings',
            children: [
                ...(this.blocked === 'auth' ? [] : [{ id: 'settings', label: t('tray.config'), icon: 'settings' }]),
                hasUpdate
                    ? { id: 'update', label: updateLabel, icon: 'update', disabled: this.updating }
                    : { id: 'check_updates', label: this.checkingUpdates ? t('tray.checking_updates') : t('tray.check_updates'), icon: 'check', disabled: this.checkingUpdates },
                ...(this.updateChannels.length > 1
                    ? [{
                        label: t('tray.channel', { name: CHANNELS[updateChannel()] }),
                        icon: 'update',
                        children: this.updateChannels.filter((c) => c in CHANNELS).map((c) => ({ id: `channel:${c}`, label: `${updateChannel() === c ? '✓ ' : ''}${CHANNELS[c]}` })),
                    }]
                    : []),
                { id: 'open_log', label: t('tray.logs'), icon: 'log' },
                { id: 'uninstall', label: t('tray.uninstall'), icon: 'quit' },
                SEP,
                ...(user ? [{ label: user.email, disabled: true }] : []),
                { label: `${APP_TITLE} ${VERSION}`, disabled: true },
            ],
        };
        const footer = [SEP, settings, ...(this.blocked === 'auth' ? [] : [{ id: 'logout', label: t('tray.logout'), icon: 'login' }]), { id: 'quit', label: t('tray.quit'), icon: 'quit' }];

        // Sin sesión, lo único que sirve es iniciarla.
        if (this.blocked === 'auth') {
            return [...header, SEP, { id: 'login', label: this.loggingIn ? t('tray.logging_in') : t('tray.login'), icon: 'login', disabled: this.loggingIn }, ...footer];
        }

        const pending = this.counts?.inbox_pending;
        const unread = this.counts?.notifications ?? 0;
        const recent = this.recent.length > 0
            ? this.recent.map((r, i) => ({ id: r.url ? `recent:${i}` : undefined, label: `${r.name} — ${recentLabel(r.status)}`, disabled: !r.url }))
            : [{ label: t('tray.recent_none'), disabled: true }];

        return [
            ...header,
            // La actualización, arriba y a la vista sólo cuando hay una.
            ...(hasUpdate ? [{ id: 'update', label: updateLabel, icon: 'update', disabled: this.updating }] : []),
            SEP,
            ...(this.printStatus.menu().length > 0 ? [...this.printStatus.menu(), SEP] : []),
            // Pausa global: frena la importación de modelos y la sincronización con Drive.
            { id: 'toggle_pause', label: this.paused ? t('tray.resume_all') : t('tray.pause_all'), icon: this.paused ? 'resume' : 'pause' },
            { id: 'open_notifications', label: `${t('tray.notifications')}${unread ? ` (${unread})` : ''}`, icon: 'notifications' },
            SEP,
            // Importación de modelos: lo que sube el agente a «Por importar» desde el slicer.
            {
                label: `${t('tray.import')}${pending ? ` (${pending})` : ''}`,
                icon: 'inbox',
                children: [
                    { id: 'open_inbox', label: `${t('tray.view_in_app')}${pending ? ` (${pending})` : ''}`, icon: 'inbox' },
                    { id: 'slicer_config', label: this.folder() ? t('tray.config_folder') : t('tray.choose_folder'), icon: 'settings' },
                    { label: t('tray.recent'), icon: 'recent', children: recent },
                    SEP,
                    { id: 'upload_file', label: t('tray.upload_file'), icon: 'upload', disabled: !this.config },
                    { id: 'open_folder', label: t('tray.open_folder'), icon: 'folder', disabled: !this.folder() },
                ],
            },
            ...this.driveSyncMenu(),
            ...footer,
        ];
    }

    /** Estado del ícono mientras pasa algo (subida, actualización); el menú lo repite arriba. */
    setTrayStatus(status, icon) {
        this.trayStatus = status;
        this.trayIcon = icon;
        updateTray(this.trayState());
    }

    /**
     * Estado «en reposo» (sin sesión, versión vieja, pausado o al día) y el resto del menú. Si
     * está subiendo, el estado lo maneja el progreso y acá sólo se refresca lo demás.
     */
    refreshTray() {
        if (!this.uploadingName) {
            if (this.blocked === 'auth') {
                this.trayStatus = this.loggingIn ? t('tray.status_waiting_auth') : t('tray.status_no_session');
                this.trayIcon = 'error';
            } else if (this.blocked === 'subscription') {
                this.trayStatus = this.subscriptionCode === 'account_closing' ? t('tray.status_account_closed') : this.subscriptionCode === 'payment_disputed' ? t('tray.status_payment_reversed') : t('tray.status_subscription_expired');
                this.trayIcon = 'error';
            } else if (this.blocked === 'version') {
                this.trayStatus = t('tray.status_must_update');
                this.trayIcon = 'error';
            } else if (this.paused) {
                this.trayStatus = `${t('tray.status_paused')}${this.queue.length ? ` · ${t('tray.status_queued', { n: this.queue.length })}` : ''}`;
                this.trayIcon = 'paused';
            } else if (this.config) {
                this.trayStatus = this.driveSyncText ?? (this.folder() || BRIDGE_ONLY ? t('tray.status_synced') : t('tray.status_no_folder'));
                this.trayIcon = this.driveSyncText ? 'busy' : 'idle';
            } else {
                this.trayStatus = t('tray.status_connecting');
                this.trayIcon = 'idle';
            }
        }
        updateTray(this.trayState());
    }

    /** «Sincronización Drive»: una entrada por sincronización de esta computadora, con sus ajustes rápidos. */
    driveSyncMenu() {
        const mine = this.driveSyncList.filter((s) => s.this_device);
        if (this.driveSyncDenied || !this.driveModule) return [];

        const entries = mine.map((s) => {
            const running = this.driveSyncText?.startsWith(`Drive · ${s.name}:`);
            const state = this.paused || !s.enabled ? t('tray.drive_paused') : running ? this.driveSyncText.slice(`Drive · ${s.name}: `.length) : s.status_label.toLowerCase();
            const id = (a) => `dsync:${s.id}:${a}`;

            return {
                label: `${s.name} — ${state}`,
                children: [
                    { label: `${t('tray.drive_files', { n: s.files_count })} · ${s.local_path}`, disabled: true },
                    ...(s.last_error ? [{ label: s.last_error.slice(0, 80), disabled: true }] : []),
                    SEP,
                    ...(s.blocked_deletions > 0
                        ? [
                              { id: id('confirm'), label: t('tray.drive_confirm', { n: s.blocked_deletions }), icon: 'check' },
                              { id: id('keep'), label: t('tray.drive_keep') },
                              SEP,
                          ]
                        : []),
                    { id: id('scan'), label: t('tray.drive_scan'), icon: 'resume', disabled: !s.enabled },
                    { id: id('path'), label: t('tray.drive_change_path'), icon: 'folder' },
                    { id: id('mirror'), label: s.mirror_deletes ? t('tray.drive_mirror_on') : t('tray.drive_mirror_off') },
                    { id: id('open'), label: t('tray.open_folder') },
                ],
            };
        });

        return [{ label: t('tray.drive'), icon: 'cloud', children: [...(entries.length > 0 ? entries : [{ label: t('tray.drive_none'), disabled: true }]), SEP, { id: 'dsync:config', label: t('tray.drive_config'), icon: 'settings' }, { id: 'dsync:web', label: t('tray.drive_all_web') }] }];
    }

    /** Relee las sincronizaciones del server para el submenú (como mucho cada 20 s, salvo `force`). */
    async loadDriveSyncs(force = false) {
        if (!this.api || this.blocked) return;
        if (!force && Date.now() - this.driveSyncListAt < 20_000) return;
        this.driveSyncListAt = Date.now();
        try {
            const { data } = await this.api.get('/drive-syncs');
            const next = data.data ?? [];
            if (JSON.stringify(next) !== JSON.stringify(this.driveSyncList)) {
                this.driveSyncList = next;
                this.refreshTray();
            }
            if (this.driveSyncDenied) {
                this.driveSyncDenied = false;
                this.refreshTray();
            }
        } catch (err) {
            // Sin permiso de Drive el submenú no aparece; sin red queda como estaba.
            if (err?.status === 403 && !this.driveSyncDenied) {
                this.driveSyncDenied = true;
                this.refreshTray();
            }
        }
    }

    async driveSyncAction(id, action) {
        const sync = this.driveSyncList.find((s) => s.id === id);
        if (!sync) return;
        const base = `/drive-syncs/${id}`;
        try {
            switch (action) {
                case 'scan':
                    await this.api.post(`${base}/scan`, {});
                    this.driveSync.requestScan(id);
                    notify('Sincronización Drive', `${sync.name}: comprobando…`, 'info');
                    break;
                case 'mirror':
                    await this.api.request('PATCH', base, { json: { mirror_deletes: !sync.mirror_deletes } });
                    break;
                case 'confirm':
                    await this.api.post(`${base}/confirm-deletions`, {});
                    break;
                case 'keep':
                    await this.api.post(`${base}/keep-deleted`, {});
                    break;
                case 'open':
                    openUrl(expandHome(sync.local_path));
                    return;
                case 'path': {
                    const path = await pickFolder(expandHome(sync.local_path));
                    if (!path) return;
                    await this.api.request('PATCH', base, { json: { local_path: path } });
                    notify('Sincronización Drive', `«${sync.name}» ahora sincroniza ${path}`, 'success');
                    break;
                }
            }
        } catch (err) {
            warn(`Drive sync action ${action}: ${err.message}`);
            notify('Sincronización Drive', err.message, 'error');
        }
        this.etag = null;
        await this.refreshConfig();
        await this.loadDriveSyncs(true);
    }

    /** Lo que muestran Inicio y Ajustes de la ventana local (lo mismo que el menú del ícono, en pantalla). */
    homeState() {
        const user = this.me?.user;
        const syncs = this.driveSyncList.filter((s) => s.this_device);
        const latest = this.update?.version;

        return {
            version: VERSION,
            updating: this.updateProgress,
            signedIn: this.config !== null && this.blocked !== 'auth',
            blocked: this.blocked ?? null,
            status: this.trayStatus,
            host: new URL(this.baseUrl).host,
            user: user ? { name: user.name, email: user.email } : null,
            paused: this.paused,
            folder: this.folder(),
            pending: this.counts?.inbox_pending ?? null,
            unread: this.counts?.notifications ?? 0,
            driveCount: this.driveModule ? syncs.length : null,
            driveBusy: Boolean(this.driveSyncText),
            driveConflicts: syncs.reduce((n, s) => n + (s.blocked_deletions > 0 ? 1 : 0), 0),
            recent: this.recent.slice(0, 8).map((r) => ({ name: r.name, status: r.status, label: recentLabel(r.status), canOpen: Boolean(r.url) })),
            update: wantsChange(this.update) ? latest : null,
            checkingUpdates: this.checkingUpdates,
            channel: updateChannel(),
            channels: this.updateChannels.filter((c) => c in CHANNELS).map((c) => ({ id: c, label: CHANNELS[c] })),
            autostart: autostartEnabled(),
            bridgeOnly: BRIDGE_ONLY,
        };
    }

    /** Acciones que la ventana local puede pedir: sólo las de esta lista (el resto se ignora). */
    configAction({ id, index, value } = {}) {
        const simple = ['toggle_pause', 'upload_file', 'open_folder', 'open_inbox', 'open_notifications', 'check_updates', 'update', 'logout', 'open_log', 'login'];
        if (simple.includes(id)) {
            this.onTrayAction(id);
        } else if (id === 'sync_all') {
            this.driveSync.requestScanAll();
        } else if (id === 'open_web') {
            openUrl(this.baseUrl);
        } else if (id === 'channel') {
            this.changeChannel(String(value));
        } else if (id === 'open_recent') {
            this.onTrayAction(`recent:${Number(index)}`);
        } else if (id === 'autostart') {
            try {
                setAutostart(Boolean(value), this.baseUrl);
            } catch (err) {
                warn(`Could not change autostart: ${err.message}`);
                return false;
            }
        } else {
            return false;
        }

        return true;
    }

    onTrayAction(action) {
        const base = this.baseUrl.replace(/\/+$/, '');
        const dsync = /^dsync:(\d+):([a-z]+)$/.exec(action);
        if (dsync) {
            this.driveSyncAction(Number(dsync[1]), dsync[2]);

            return;
        }
        if (action === 'dsync:config' || action === 'slicer_config') {
            this.openConfig(action === 'slicer_config' ? 'slicer' : 'drive');

            return;
        }
        if (action === 'dsync:web') {
            openUrl(`${base}/profile?section=agente`);

            return;
        }
        switch (action) {
            case 'open_inbox':
                openUrl(this.inboxUrl ?? `${base}/models/inbox`);
                break;
            case 'open_notifications':
                openUrl(this.me?.notifications_url ?? `${base}/notifications`);
                break;
            case 'open_folder':
                if (!this.config) break;
                if (!this.folder()) break;
                ensureDir(this.folder());
                openUrl(this.folder());
                break;
            case 'settings':
                this.openConfig('home');
                break;
            case 'queue':
                openUrl(`${base}/print-jobs/queue`);
                break;
            case 'monitor':
                openUrl(`${base}/monitor`);
                break;
            case 'update':
                this.updateFromTray();
                break;
            case 'login':
                this.loginFromTray();
                break;
            case 'logout':
                this.logoutFromTray().catch((err) => notify('No se pudo cerrar la sesión', err.message, 'error'));
                break;
            case 'uninstall':
                this.uninstallFromTray().catch((err) => notify('No se pudo desinstalar', err.message, 'error'));
                break;
            case 'quit':
                this.quit();
                break;
            case 'toggle_pause':
                this.paused = !this.paused;
                log(this.paused ? 'Sync paused' : 'Sync resumed');
                this.refreshTray();
                if (!this.paused) {
                    this.drain();
                    this.driveSync.requestScanAll(); // la pausa cortó las revisiones de Drive en curso
                }
                break;
            case 'upload_file':
                this.uploadFromTray();
                break;
            case 'check_updates':
                this.checkUpdatesNow();
                break;
            case 'open_log':
                this.openLog();
                break;
            default:
                if (action.startsWith('channel:')) {
                    this.changeChannel(action.slice(8));
                } else if (action.startsWith('ack:')) {
                    // La X de la píldora de error: se da por visto acá y se le pide a la impresora que descarte el error.
                    const id = Number(action.slice(4)) || action.slice(4);
                    if (this.printStatus.acknowledge(id)) {
                        this.refreshTray();
                        this.clearPrinterError(id);
                    }
                } else if (action.startsWith('print:')) {
                    const id = action.slice(6);
                    const url = this.printStatus.url(id); // antes de marcar el error como visto: después ya no está en la lista
                    this.printStatus.acknowledge(Number(id) || id);
                    this.refreshTray();
                    openUrl(url && new URL(url).origin === new URL(base).origin ? url : `${base}/monitor`);
                } else if (action.startsWith('send:')) {
                    const url = this.printStatus.sendUrl(action.slice(5));
                    openUrl(url && new URL(url).origin === new URL(base).origin ? url : `${base}/monitor`);
                } else if (action.startsWith('recent:')) {
                    const url = this.recent[Number(action.slice(7))]?.url;
                    if (url) openUrl(url);
                }
        }
    }

    /** Le pide al servidor que descarte el error en la impresora (MQTT). Si no se puede, un aviso corto lo dice. */
    async clearPrinterError(id) {
        if (id === 'demo') return; // la demo no tiene impresora real
        try {
            const { data } = await this.api.post(`/prints/${id}/clear-error`, {});
            if (data?.ok === false) {
                warn(`Could not clear the printer error: ${data.message}`);
                notify('No se pudo descartar el error', String(data.message ?? '').slice(0, 42), 'error');
            }
        } catch (err) {
            warn(`Could not clear the printer error: ${err.message}`);
        }
    }

    /** Con la sesión recién guardada (desde donde sea): retoma sin reiniciar. */
    async afterLogin(url) {
        this.baseUrl = url;
        this.etag = null;
        this.authNotified = false;
        if (await this.refreshConfig()) {
            await this.loadMe(); // el nombre para el saludo (refreshConfig lo pide sin esperar)
            const user = this.me?.user?.name;
            notify(user ? `Bienvenido ${user}` : 'Bienvenido', 'Ya podés usar HexPrint Agent', 'success');
        }
        this.wake?.();
        this.refreshTray();
    }

    /**
     * «Cerrar sesión» del ícono: revoca la sesión y deja todo quieto. Instalado como servicio se reinicia (arranca
     * limpio y abre la bienvenida); corriendo a mano, queda esperando un nuevo inicio de sesión.
     */
    async logoutFromTray() {
        const sure = await askConfirm({
            title: '¿Cerrar sesión?',
            text: 'Esta computadora deja de importar y sincronizar hasta que vuelvas a conectarla.',
            confirmLabel: 'Cerrar sesión',
        });
        if (!sure) return;

        await this.watcher?.close();
        this.watcher = null;
        this.watchKey = null;
        this.bridge?.stop('se cerró la sesión');
        await this.driveSync.stopAll();
        await logout();
        log('Logged out from the tray icon');

        const restarts = process.platform === 'win32' ? restartWindows() : isInstalledMac() || runningUnderLaunchd() || isInstalledLinux() || runningUnderSystemd();
        if (restarts) {
            stopTray();
            hideProgress();
            process.exit(0);
        }

        this.config = null;
        this.etag = null;
        this.block('auth', 'Se cerró la sesión', 'Logged out; paused until login');
        this.openWelcome();
    }

    /**
     * «Desinstalar» del ícono: confirma, cierra la sesión y le pasa la limpieza a otro proceso, que da de baja el
     * servicio (y con eso termina a este). Hacerlo acá mismo cortaría la desinstalación a la mitad.
     */
    async uninstallFromTray() {
        const sure = await askConfirm({
            title: '¿Desinstalar HexPrint Agent?',
            text: 'Se cierra la sesión y se quita de esta computadora. Tus carpetas y archivos no se tocan.',
            confirmLabel: 'Desinstalar',
        });
        if (!sure) return;

        await this.watcher?.close();
        this.watcher = null;
        this.bridge?.stop('se desinstala el agente');
        await this.driveSync.stopAll();
        // Con perfil, el proceso hijo lo hereda por PRISMA_AGENT_PROFILE.
        if (await getToken(this.baseUrl)) await logout();
        log('Uninstalling from the tray icon');
        notify('Desinstalando HexPrint Agent', 'Para volver a usarlo, instalalo desde Mi perfil en tu taller.', 'success');

        const [cmd, ...pre] = selfCommand();
        spawn(cmd, [...pre, 'uninstall', '--purge'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        // Si corría a mano (sin servicio que lo termine), se cierra solo.
        setTimeout(() => {
            stopTray();
            hideProgress();
            process.exit(0);
        }, 5000);
    }

    openWelcome() {
        this.welcomeUi
            .ensure()
            .then((url) => openUrl(url))
            .catch((err) => notify('No se pudo abrir la bienvenida', err.message, 'error'));
    }

    openConfig(tab) {
        this.configUi
            .ensure()
            .then((url) => openUrl(`${url}#${tab}`))
            .catch((err) => notify('Configuración', `No se pudo abrir: ${err.message}`, 'error'));
    }

    /**
     * «Iniciar sesión…» del ícono (o del aviso de sesión vencida): el mismo login de
     * `prisma-agent login` (abre el navegador para autorizar) contra el Prisma de este agente.
     * Al volver, retoma sin reiniciar: relee la config y arranca a vigilar.
     */
    async loginFromTray() {
        if (hasDisplay()) return this.openWelcome();
        if (this.loggingIn) return;
        this.loggingIn = true;
        this.refreshTray();
        try {
            await login({ url: this.baseUrl, quiet: true });
            await this.afterLogin(this.baseUrl);
        } catch (err) {
            warn(`Login failed: ${err.message}`);
            notify('No se pudo iniciar sesión', err.message, 'error');
        } finally {
            this.loggingIn = false;
            this.refreshTray();
        }
    }

    /** «Subir un archivo…»: un 3MF de cualquier lado (no se mueve ni se borra después). */
    async uploadFromTray() {
        if (!this.config || this.blocked) return;
        let path;
        try {
            path = await pickFile(this.folder() ?? homedir());
        } catch (err) {
            notify('No se pudo abrir el selector', err.message, 'error');
            return;
        }
        if (!path) return;
        if (!/\.3mf$/i.test(path)) {
            notify('Sólo archivos .3mf', basename(path), 'error');
            return;
        }
        this.manual.add(path);
        this.enqueue(path);
        if (this.paused) notify('Sincronización en pausa', `${basename(path)} se sube al reanudar.`);
    }

    /**
     * Cambia de canal (Ajustes → Canal de actualizaciones): lo guarda, avisa y consulta ya. Pasar de
     * beta a estable es bajar de versión: el server lo pide como «revertir» y se instala solo.
     */
    changeChannel(channel) {
        if (!(channel in CHANNELS) || channel === updateChannel()) return;
        writePrefs({ update_channel: channel });
        log(`Update channel changed to ${channel}`);
        notify(`Canal ${CHANNELS[channel]}`, channel === 'dev'
            ? 'Vas a recibir cada build de desarrollo (interno).'
            : channel === 'beta'
                ? 'Vas a recibir las versiones de prueba antes que el resto.'
                : 'Vas a recibir sólo las versiones estables (si tenés una beta, vuelve a la estable).', 'info');
        this.refreshTray();
        this.checkUpdatesNow();
    }

    /** «Buscar actualizaciones»: consulta ya (sin esperar los 5 min) y, si hay, pregunta. */
    async checkUpdatesNow() {
        if (this.checkingUpdates) return;
        this.checkingUpdates = true;
        this.refreshTray();
        try {
            this.etag = null;
            await this.refreshConfig();
            const latest = this.update?.version;
            if (!wantsChange(this.update)) {
                notify('Estás al día', `Tenés la última versión v${VERSION}.`, 'success');
            } else if (this.busy || this.queue.length > 0) {
                notify(`Hay una versión nueva (${latest})`, 'Cuando termine de subir, usá «Actualización disponible» en el menú.');
            } else {
                await this.maybeUpdate(false, { force: true });
            }
        } finally {
            this.checkingUpdates = false;
            this.refreshTray();
        }
    }

    /**
     * «Ver log» desde Mi perfil o Administración: sube la cola del log del servicio. Corriendo
     * en una terminal no hay archivo (el log es la salida de la terminal) y se avisa.
     */
    async sendLog(tailBytes, request = {}) {
        const path = ownLogFile() ?? (runningUnderLaunchd() ? MAC_LOG : null);
        let payload;
        try {
            if (request.printer_id != null) {
                // Log de una impresora: un día a la vez, de la carpeta propia del agente (sirve también en Docker, sin archivo de servicio).
                const days = listDays(request.printer_id);
                const day = days.includes(request.day) ? request.day : days[0];
                if (!day) throw new Error('Todavía no hay registro de esta impresora en esta computadora. Se empieza a guardar cuando el puente la nombra en su log.');
                payload = { text: readPrinterDay(request.printer_id, day) || '(el día está vacío)', path: null, truncated: false, days, day };
                await this.api.post('/log', payload);
                log(`Printer log sent to the web (printer ${request.printer_id}, ${day})`);

                return;
            }
            if (!path) throw new Error('El agente corre en una terminal: no hay archivo de log, la salida está en esa terminal.');
            const { text, truncated } = readLogTail(path, Math.min(Number(tailBytes) || 150_000, 250_000));
            payload = { text: text || '(el log está vacío)', path, truncated };
        } catch (err) {
            payload = { error: err.message };
        }

        try {
            await this.api.post('/log', payload);
            log(payload.error ? `Log requested from the web, not sent: ${payload.error}` : 'Log sent to the web');
        } catch (err) {
            warn(`Could not send the log: ${err.message}`);
        }
    }

    /**
     * Avisos de escritorio del server (hoy: terminó, falló o se canceló una impresión, con la
     * foto de la cámara). Se muestran de a uno, cada uno su tiempo, sin frenar el sondeo.
     */
    enqueueAlerts(alerts) {
        this.alertQueue.push(...alerts);
        if (this.showingAlerts) return;
        this.showingAlerts = true;
        (async () => {
            while (this.alertQueue.length > 0) {
                const alert = this.alertQueue.shift();
                const image = alert.image ? await this.downloadAlertImage(alert) : null;
                log(`Desktop alert #${alert.id}${image ? ' (with photo)' : ''}`);
                const actions = this.alertActions(alert);
                // En macOS, un aviso que sólo abre una pantalla (terminó, falló, se canceló) sale en la ventanita del agente, con
                // la foto grande, igual que el avance. Los que piden responder (aprobar, rechazar, apagar) siguen en el centro
                // de notificaciones, que tiene botones y campo de texto; y si el auxiliar de la bandeja no está vivo, también.
                // Con la tarjeta (anillo, foto y hasta dos botones) salen todos menos los que piden escribir un texto (rechazar con motivo).
                const inPopup = process.platform === 'darwin' && popupAlive() && !actions.some((a) => a.input);
                if (inPopup) {
                    const ms = this.showAlertCard(alert, actions, image);
                    if (this.alertQueue.length > 0) await sleep(Math.min(ms, 15_000));
                    continue;
                }
                const native = inPopup ? false : await showNative({
                    title: alert.title,
                    text: alert.text ?? '',
                    image,
                    actions,
                    origin: new URL(this.baseUrl).origin,
                    alertId: Number(alert.id),
                    onResponse: () => this.drainAlertResponses(),
                });
                if (native) continue;
                // Respaldo: la ventanita propia, con el primer botón que sólo abre una pantalla
                // (los `api` —aprobar, rechazar— piden un botón nativo, deliberado).
                const first = actions.find((a) => a.kind === 'open');
                const action = first ? { label: first.label, run: () => openUrl(first.url) } : null;
                const ms = notify(alert.title, alert.text ?? '', alert.tone ?? 'info', action, { image });
                if (this.alertQueue.length > 0) await sleep(ms);
            }
        })()
            .catch((err) => warn(`Desktop alert failed: ${err.message}`))
            .finally(() => { this.showingAlerts = false; });
    }

    /**
     * El aviso como tarjeta del agente (macOS): anillo con el icono, título, texto, la foto si la hay y hasta dos botones.
     * Los botones `api` (apagar, mantener encendida) mandan la respuesta por el mismo camino que los nativos
     * (RESPONSES_DIR + drainAlertResponses). Devuelve cuánto queda en pantalla (ms).
     */
    showAlertCard(alert, actions, image) {
        const hasApi = actions.some((a) => a.kind === 'api');
        const buttons = actions.filter((a) => (hasApi ? a.kind === 'api' : true)).slice(0, 2).map((a) => ({
            label: a.label,
            run: a.kind === 'open'
                ? () => openUrl(a.url)
                : () => {
                    ensureDir(RESPONSES_DIR);
                    writeFileSync(join(RESPONSES_DIR, `${Date.now()}-${alert.id}-${a.id}.json`), JSON.stringify({ alert: Number(alert.id), action: a.id, text: '' }));
                    this.drainAlertResponses();
                },
        }));
        const power = alert.icon === 'power';

        return showMessage(alert.title, alert.text ?? '', power ? 'warning' : (alert.tone ?? 'info'), null, {
            image,
            icon: alert.icon ?? null,
            actions: buttons,
            // Una pregunta con respuesta (apagar o no) queda hasta que la contesten o venza en el server.
            durationMs: hasApi ? 5 * 60_000 : null,
        });
    }

    /**
     * Botones del aviso. `open`: sólo URLs del propio server (si no, se descartan). `api`: el server
     * resuelve una acción de su lista cerrada (aprobar, rechazar…); con `input` pide un texto
     * (macOS). Un aviso de un server viejo, sin `actions`, vale como un único «Ver impresión».
     */
    alertActions(alert) {
        const origin = new URL(this.baseUrl).origin;
        const sameOrigin = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
        const list = Array.isArray(alert.actions) && alert.actions.length > 0
            ? alert.actions
            : alert.url ? [{ id: 'open', label: 'Ver impresión', kind: 'open', url: alert.url }] : [];

        return list
            .filter((a) => a.label && (
                (a.kind === 'open' && sameOrigin(a.url))
                || (a.kind === 'api' && /^[a-z_]{1,40}$/.test(String(a.id ?? '')))
            ))
            .map((a) => (a.kind === 'api' && a.input
                ? { ...a, input: { placeholder: String(a.input.placeholder ?? '').slice(0, 80), button: String(a.input.button ?? a.label).slice(0, 40) } }
                : a))
            .slice(0, 3);
    }

    /**
     * Manda al server lo que el usuario respondió en un aviso (botón `api`; el ayudante de macOS deja
     * un archivo por respuesta en RESPONSES_DIR) y muestra el resultado. Un error pasajero la deja
     * para el próximo sondeo (hasta RESPONSE_MAX_AGE_MS); el resto se avisa y se descarta.
     */
    async drainAlertResponses() {
        if (this.drainingResponses || !this.api) return;
        this.drainingResponses = true;
        try {
            let names = [];
            try { names = readdirSync(RESPONSES_DIR).filter((n) => n.endsWith('.json')).sort(); } catch { return; }
            for (const name of names) {
                const file = join(RESPONSES_DIR, name);
                let response;
                try { response = JSON.parse(readFileSync(file, 'utf8')); } catch { rmSync(file, { force: true }); continue; }
                const alert = Number(response.alert);
                const action = String(response.action ?? '');
                if (!Number.isInteger(alert) || alert <= 0 || !/^[a-z_]{1,40}$/.test(action)) { rmSync(file, { force: true }); continue; }

                try {
                    const { data } = await this.api.post(`/alerts/${alert}/actions/${action}`, { text: String(response.text ?? '').slice(0, 255) });
                    rmSync(file, { force: true });
                    log(`Alert #${alert} answered (${action}): ${data?.message ?? 'ok'}`);
                    await this.showResult(data?.already ? 'Sin cambios' : data?.ok ? 'Listo' : 'No se pudo', data?.message ?? '', data?.ok ? 'success' : 'error');
                } catch (err) {
                    const age = Date.now() - statSync(file).mtimeMs;
                    if (err.retryable && age < RESPONSE_MAX_AGE_MS) { warn(`Alert #${alert} answer postponed: ${err.message}`); continue; }
                    rmSync(file, { force: true });
                    warn(`Alert #${alert} answer failed: ${err.message}`);
                    await this.showResult('No se pudo responder el aviso', err.message, 'error');
                }
            }
        } catch (err) {
            warn(`Draining alert responses failed: ${err.message}`);
        } finally {
            this.drainingResponses = false;
        }
    }

    /** Aviso corto, sin botones, con el resultado de una respuesta (nativo; la ventanita de respaldo). */
    async showResult(title, text, tone) {
        if (process.platform === 'darwin' && popupAlive()) {
            showMessage(title, text, tone, null, { icon: tone === 'error' ? 'exclamationmark' : 'checkmark' });
            return;
        }
        const native = await showNative({ title, text, origin: new URL(this.baseUrl).origin, wait: 10 });
        if (!native) notify(title, text, tone);
    }

    /**
     * Baja la foto de lo que se imprime (`thumb` de cada impresión en `prints`) a la carpeta de estado, una vez por
     * `thumb_key`, para la tarjeta del popup. Si falla, vuelve a intentar a los 5 minutos. true si hay fotos nuevas.
     */
    async syncPrintThumbs(prints) {
        if (process.platform !== 'darwin' || !Array.isArray(prints)) return false;
        let changed = false;
        for (const p of prints) {
            const key = p.thumb_key;
            if (!p.thumb || typeof key !== 'string' || !/^[a-f0-9]{8,32}$/.test(key) || this.printStatus.thumbs[key]) continue;
            const file = join(THUMBS_DIR, `${key}.img`);
            if (existsSync(file)) {
                this.printStatus.thumbs[key] = file;
                changed = true;
                continue;
            }
            if ((this.thumbRetry.get(key) ?? 0) > Date.now()) continue;
            try {
                const res = await this.api.get(p.thumb, { raw: true });
                if (!res.ok) {
                    // El servidor explica por qué no hay foto (JSON con message): sin eso un 404 no dice nada.
                    let why = '';
                    try { why = (JSON.parse(await res.text()).message || '').toString().slice(0, 200); } catch { /* sin detalle */ }
                    throw new Error(`HTTP ${res.status}${why ? ` (${why})` : ''}`);
                }
                ensureDir(THUMBS_DIR);
                writeFileSync(file, Buffer.from(await res.arrayBuffer()));
                this.printStatus.thumbs[key] = file;
                changed = true;
                this.pruneThumbs();
            } catch (err) {
                this.thumbRetry.set(key, Date.now() + 5 * 60_000);
                warn(`Could not download the print photo: ${err.message}`);
            }
        }

        return changed;
    }

    pruneThumbs() {
        try {
            readdirSync(THUMBS_DIR)
                .map((name) => ({ name, path: join(THUMBS_DIR, name), at: statSync(join(THUMBS_DIR, name)).mtimeMs }))
                .sort((a, b) => b.at - a.at)
                .slice(THUMBS_KEEP)
                .forEach((f) => {
                    rmSync(f.path, { force: true });
                    delete this.printStatus.thumbs[f.name.replace(/\.img$/, '')];
                });
        } catch {
            // No pasa nada si quedan fotos de más.
        }
    }

    /** Baja la foto de un aviso a la carpeta de estado (quedan las últimas). null si no se pudo. */
    async downloadAlertImage(alert) {
        try {
            const res = await this.api.get(alert.image, { raw: true });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            ensureDir(ALERTS_DIR);
            const file = join(ALERTS_DIR, `${Number(alert.id)}.jpg`);
            writeFileSync(file, Buffer.from(await res.arrayBuffer()));
            this.pruneAlertImages();
            return file;
        } catch (err) {
            warn(`Could not download the alert photo: ${err.message}`);
            return null;
        }
    }

    pruneAlertImages() {
        try {
            readdirSync(ALERTS_DIR)
                .map((name) => ({ path: join(ALERTS_DIR, name), at: statSync(join(ALERTS_DIR, name)).mtimeMs }))
                .sort((a, b) => b.at - a.at)
                .slice(ALERT_IMAGES_KEEP)
                .forEach((f) => rmSync(f.path, { force: true }));
        } catch {
            // No pasa nada si quedan fotos de más.
        }
    }

    /** «Ver registro»: el log del servicio (instalado). Corriendo a mano, el log es la terminal. */
    openLog() {
        // La vista de logs de la pantalla local (con filtros); sin archivo avisa ahí mismo.
        this.configUi
            .ensure()
            .then((url) => openUrl(`${url}#logs`))
            .catch((err) => notify('Ver logs', `No se pudo abrir: ${err.message}`, 'error'));
    }

    /** Últimos subidos (para el menú): se guarda en la carpeta de estado, sobrevive reinicios. */
    trackRecent(name, patch) {
        let entry = this.recent.find((r) => r.name === name);
        if (!entry) {
            entry = { name };
            this.recent.unshift(entry);
            this.recent.splice(RECENT_MAX);
        }
        Object.assign(entry, patch, { at: Date.now() });
        try {
            ensureDir(STATE_DIR);
            writeFileSync(RECENT_FILE, JSON.stringify(this.recent));
        } catch {
            // Sin archivo, el menú igual los muestra hasta que se reinicie.
        }
        updateTray(this.trayState());
    }

    /**
     * «Cerrar» del ícono: deja de vigilar y se va el ícono. Lo que quede en la carpeta se sube
     * la próxima vez que arranque (al iniciar sesión en la computadora, o con `run`/`install`).
     */
    async quit() {
        log('Quit from the tray icon');
        stopTray();
        hideProgress();
        await this.watcher?.close();
            this.bridge.stop('el agente se detiene');
            await this.driveSync.stopAll();
        clearPid();
        if (runningUnderLaunchd()) stopServiceUntilLogin(); // si no, KeepAlive lo relanza
        process.exit(0);
    }

    /** «Actualizar a X» del menú: ya lo eligieron, no se pregunta. */
    async updateFromTray() {
        const latest = this.update?.version;
        if (!wantsChange(this.update) || this.updating) return;
        if (!canSelfUpdate()) {
            this.onTrayAction('settings'); // instalado desde el repo: el comando está en Mi perfil
            return;
        }
        this.updating = true;
        try {
            await this.applyUpdate(latest);
        } finally {
            this.updating = false;
        }
    }

    /** Carpeta de importación, o null si todavía no se eligió (nunca `resolve('')`: sería la carpeta actual). */
    folder() {
        const folder = String(this.config?.watch_folder ?? '').trim();
        return folder === '' ? null : resolve(expandHome(folder));
    }

    async startWatcher() {
        if (BRIDGE_ONLY) return; // sin bandeja del slicer: no vigila ni crea carpetas
        await this.watcher?.close();
        // El watcher nuevo vuelve a emitir todo lo que hay en la carpeta: la cola arranca de cero.
        this.queue = [];
        this.queued.clear();

        const folder = this.folder();
        if (folder === null) {
            this.watcher = null;
            log('No import folder chosen yet');
            return;
        }
        for (const dir of [folder, join(folder, UPLOADED_DIR), join(folder, ERROR_DIR)]) {
            ensureDir(dir);
        }

        const extensions = (this.config.extensions ?? ['3mf']).map((e) => `.${String(e).toLowerCase()}`);
        const skipDirs = [join(folder, UPLOADED_DIR), join(folder, ERROR_DIR)];

        const ignored = (path, stats) => {
            const name = basename(path);
            if (path === folder) return false;
            // Ocultos y temporales: Bambu Studio escribe `x.gcode.3mf.tmp` y lo renombra (spike F0).
            if (name.startsWith('.') || /\.(tmp|part|crdownload|download)$/i.test(name)) return true;
            if (skipDirs.some((d) => path === d || path.startsWith(d + sep))) return true;
            if (stats?.isFile()) return !extensions.includes(extname(name).toLowerCase());
            return false;
        };

        log(`Watching ${folder}${this.config.recursive ? ' (recursive)' : ''}`);

        this.watcher = watch(folder, {
            ignored,
            depth: this.config.recursive ? 20 : 0,
            ignoreInitial: false,
            awaitWriteFinish: { stabilityThreshold: Math.max(200, this.config.stable_ms ?? 1000), pollInterval: 200 },
        });

        this.watcher.on('add', (path) => this.enqueue(path));
        this.watcher.on('change', (path) => this.enqueue(path));
        this.watcher.on('error', (err) => warn(`Watcher error: ${err.message}`));
    }

    enqueue(path) {
        if (this.queued.has(path)) return;
        this.queued.add(path);
        this.queue.push(path);
        this.drain();
    }

    async drain() {
        if (this.busy) return;
        this.busy = true;
        try {
            while (this.queue.length > 0) {
                if (this.blocked || this.paused) {
                    this.refreshTray(); // «Pausado · N en espera»
                    return;
                }
                const path = this.queue.shift();
                try {
                    await this.process(path);
                } finally {
                    this.queued.delete(path);
                }
            }
        } finally {
            this.busy = false;
        }
    }

    async process(path) {
        if (!existsSync(path)) return;

        const name = basename(path);
        const cfg = this.config;
        log(`Uploading ${name}`);
        this.uploadingName = name;
        try {
            await this.upload(path, name, cfg);
        } finally {
            this.uploadingName = null;
            // Si no llegó a «verificando» (falló, ya estaba subido o se bloqueó), la tarjeta se va con la subida.
            if (UPLOAD_CARDS && this.printStatus.uploads.get(name)?.phase !== 'verify') this.endUploadCard(name);
            this.manual.delete(path);
            if (this.queue.length === 0) this.refreshTray();
        }
    }

    async upload(path, name, cfg) {
        // Ventanita de progreso (con los avisos activados en Mi perfil).
        const queued = () => (this.queue.length > 0 ? ` · ${this.queue.length} más en cola` : '');
        let shown = 0; // un reintento vuelve a mandar la parte: la barra no retrocede
        const onProgress = cfg.notify_desktop
            ? ({ phase, sent, total }) => {
                if (phase === 'hash') {
                    if (UPLOAD_CARDS) this.uploadCard(name, { phase: 'hash' }, { force: true });
                    else showProgress({ title: `Preparando…${queued()}`, text: name, pct: null });
                    this.setTrayStatus(`Preparando ${name}`, 'busy');
                    return;
                }
                const pct = Math.max(shown, total > 0 ? (sent * 100) / total : 100);
                // El ícono, de a 10 % (cada cambio reescribe su menú).
                if (Math.floor(pct / 10) !== Math.floor(shown / 10) || shown === 0) {
                    this.setTrayStatus(`Subiendo ${name} - ${Math.floor(pct / 10) * 10}%`, 'busy');
                }
                shown = pct;
                if (UPLOAD_CARDS) this.uploadCard(name, { phase: 'send', pct });
                else showProgress({ title: `Subiendo ${Math.floor(pct)}%${queued()}`, text: name, pct });
            }
            : undefined;

        // Subido con «Subir un archivo…»: no está en la carpeta, así que no se mueve ni se borra.
        const manual = this.manual.has(path);
        this.trackRecent(name, { status: 'uploading', url: null });

        let result;
        try {
            result = await uploadFile(this.api, path, { onProgress });
        } catch (err) {
            this.trackRecent(name, { status: 'error', url: null });
            if (err instanceof ApiError && err.status === 401) {
                // El archivo queda en la carpeta: se reprocesa al volver a iniciar sesión.
                this.block('auth', 'Debe iniciar sesión para continuar', `${name}: upload rejected (401); paused until login`);
                return;
            }
            if (err instanceof ApiError && err.status === 402) {
                // No es culpa del archivo: queda en la carpeta y se reprocesa cuando la suscripción vuelva.
                this.blockForSubscription(err);
                return;
            }
            if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
                if (!manual) this.moveToError(path, err.message);
                this.announce('No se pudo subir', `${name}: ${err.message}`, 'error');
                return;
            }
            // Red / servidor: queda en la carpeta y se reintenta en el próximo arranque del watcher.
            warn(`${name}: upload failed, will retry: ${err.message}`);
            this.announce('No se pudo subir', `${name}: ${err.message}`, 'error');
            return;
        }

        if (!manual) this.afterUpload(path);

        if (result.duplicate) {
            this.trackRecent(name, { status: 'duplicate', url: result.url ?? null });
            log(`${name}: already uploaded${result.uploaded_by ? ` by ${result.uploaded_by}` : ''}${result.item_id ? ` (#${result.item_id})` : ''}`);
            // Con `keep` el archivo sigue en la carpeta: avisar en cada arranque sería ruido.
            if (cfg.after_upload !== 'keep') {
                this.announce('Ya está en HexPrint', `${name}${result.uploaded_by ? ` (subido por ${result.uploaded_by})` : ''}`);
            } else if (!this.busyWithOthers(name)) {
                hideProgress();
            }
            return;
        }

        log(`${name}: uploaded (#${result.item_id})`);
        this.trackRecent(name, { status: 'verifying', url: result.url ?? null });
        // «Subido» + análisis en la ventanita; el aviso llega cuando queda listo para revisar.
        if (cfg.notify_desktop) {
            if (UPLOAD_CARDS) this.uploadCard(name, { phase: 'verify' }, { force: true });
            else showProgress({ title: 'Subido, verificando...', text: name, pct: null }, { force: true });
        }

        // Esperar el análisis sin frenar la cola.
        waitForAnalysis(this.api, result.item_id)
            .then((item) => {
                if (!item) {
                    if (!this.busyWithOthers(name)) hideProgress();
                    return;
                }
                if (item.status === 'failed') {
                    this.trackRecent(name, { status: 'failed', url: item.url ?? result.url ?? null });
                    warn(`${name}: analysis failed: ${item.error ?? 'unknown error'}`);
                    // Un proyecto de 3MF sin G-code (no está sliceado): título propio y con qué hacer, no un error genérico.
                    const notSliced = /sliceado|g-?code/i.test(item.error ?? '');
                    this.announce(
                        notSliced ? 'El archivo no está sliceado' : 'No se pudo analizar',
                        notSliced ? `${name} es un proyecto sin G-code. Slicealo en el slicer y exportalo con Exportar archivo de placa sliceado.` : `${name}: ${item.error ?? 'error'}`,
                        'error',
                    );
                    return;
                }
                log(`${name}: ready for review (#${result.item_id})`);
                const url = item.url ?? this.inboxUrl;
                this.trackRecent(name, { status: 'ready', url });
                if (UPLOAD_CARDS && cfg.notify_desktop) {
                    // La misma tarjeta de la subida, en verde unos segundos; al tocarla abre la bandeja.
                    this.printStatus.uploadEnd(name, true);
                    this.refreshTray();
                } else {
                    // Con «abrir solo» activado ya se abre: el botón sería redundante.
                    this.announce('Importado correctamente', name, 'success', cfg.open_inbox_on_ready || !url ? null : { label: 'Abrir', run: () => openUrl(url) });
                }
                if (cfg.open_inbox_on_ready) openUrl(url);
            })
            .catch((err) => {
                warn(`${name}: ${err.message}`);
                if (!this.busyWithOthers(name)) hideProgress();
            })
            .finally(() => this.endUploadCard(name));
    }

    /**
     * Subida de un archivo como las impresiones: el anillo de la barra, el aviso en píldora y la tarjeta del popup. El
     * porcentaje cambia seguido: se actualiza el ícono como mucho cada 0,7 s.
     */
    uploadCard(name, state, { force = false } = {}) {
        this.printStatus.uploadProgress(name, { ...state, queued: this.queue.length });
        const now = Date.now();
        if (!force && now - this.uploadTrayAt < 700) return;
        this.uploadTrayAt = now;
        updateTray(this.trayState());
    }

    /** Termina la tarjeta de una subida (el resultado, bien o mal, ya lo da su aviso). */
    endUploadCard(name) {
        // Una que ya quedó «lista» sigue unos segundos en verde: no se descarta.
        if (!UPLOAD_CARDS || this.printStatus.uploads.get(name)?.status !== 'running') return;
        this.printStatus.uploadEnd(name);
        this.refreshTray();
    }

    /** ¿Se está subiendo (o espera en cola) otro archivo que no es `name`? */
    busyWithOthers(name) {
        return this.queue.length > 0 || (this.uploadingName !== null && this.uploadingName !== name);
    }

    /**
     * Aviso de un archivo en la ventanita (con los avisos activados). Se queda unos segundos
     * aunque haya otra subida; después la ventanita vuelve a su progreso.
     */
    announce(title, text, tone = 'info', action = null) {
        if (!(this.config?.notify_desktop ?? true)) return;
        notify(title, text, tone, action);
    }

    afterUpload(path) {
        const mode = this.config.after_upload;
        try {
            if (mode === 'delete') {
                rmSync(path, { force: true });
            } else if (mode === 'move' && this.folder()) {
                renameSync(path, this.uniqueTarget(join(this.folder(), UPLOADED_DIR), basename(path)));
            }
        } catch (err) {
            warn(`Could not ${mode === 'delete' ? 'delete' : 'move'} ${basename(path)}: ${err.message}`);
        }
    }

    moveToError(path, reason) {
        if (!this.folder()) return;
        try {
            const target = this.uniqueTarget(join(this.folder(), ERROR_DIR), basename(path));
            renameSync(path, target);
            writeFileSync(`${target}.txt`, `${new Date().toISOString()}\n${reason}\n`);
            warn(`${basename(path)}: rejected, moved to ${relative(this.folder(), target)}: ${reason}`);
        } catch (err) {
            warn(`Could not move ${basename(path)} to ${ERROR_DIR}: ${err.message}`);
        }
    }

    /** `x.gcode.3mf` → `x (2).gcode.3mf` si ya existe en el destino. */
    uniqueTarget(dir, name) {
        let target = join(dir, name);
        const match = name.match(/^(.*?)((?:\.gcode)?\.3mf)$/i) ?? [null, name, ''];
        for (let n = 2; existsSync(target); n++) {
            target = join(dir, `${match[1]} (${n})${match[2]}`);
        }
        return target;
    }
}
