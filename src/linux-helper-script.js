/**
 * Auxiliar de escritorio para Linux (Python 3 + GTK 3): ícono en la bandeja con su menú, popup con tarjetas, píldora y la ventanita
 * de progreso / avisos / preguntas. Es el mismo trabajo que hace el de Windows (PowerShell) y el de macOS (JXA), con los mismos
 * archivos de estado. Va en un texto aparte porque el agente se empaqueta en un solo ejecutable; se escribe en la carpeta de estado
 * al arrancar. Sólo ASCII adentro: el empaquetado pasa lo demás a escapes.
 */
export const LINUX_SCRIPT = String.raw`
#!/usr/bin/env python3
# Auxiliar de escritorio de HexPrint Agent para Linux (GTK 3): icono en la bandeja con su menu,
# popup con tarjetas, pildora y la ventanita de progreso / avisos / preguntas. Lee los mismos
# archivos que el de Windows y macOS (progress.json, tray.json) y contesta por los de respuesta.
# Solo ASCII: el binario pasa este texto por bun --minify.
import os
os.environ.setdefault('GDK_BACKEND', 'x11')  # Wayland no deja ubicar ventanas; con XWayland si.

import hashlib
import json
import math
import sys
import time
import traceback
import uuid

import gi
gi.require_version('Gtk', '3.0')
gi.require_version('Gdk', '3.0')
from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, Pango, PangoCairo
import cairo

Indicator = None
for _ns in ('AyatanaAppIndicator3', 'AppIndicator3'):
    try:
        gi.require_version(_ns, '0.1')
        Indicator = getattr(__import__('gi.repository', fromlist=[_ns]), _ns)
        break
    except Exception:
        Indicator = None

STATE = os.environ.get('PA_STATE', '')
RESPONSE = os.environ.get('PA_RESPONSE', '')
TRAY = os.environ.get('PA_TRAY', '')
TRAY_ACTION = os.environ.get('PA_TRAY_ACTION', '')
OWNER = int(os.environ.get('PA_OWNER', '0') or 0)
LOG = os.environ.get('PA_LOG', '')
ICON_DIR = os.path.join(os.path.dirname(STATE) or '.', 'tray-icons')


def log(msg):
    try:
        with open(LOG, 'a') as fh:
            fh.write(time.strftime('%Y-%m-%dT%H:%M:%S') + ' linux-ui: ' + str(msg) + '\n')
    except Exception:
        pass


def now_ms():
    return int(time.time() * 1000)


def read_json(path):
    try:
        with open(path, 'r', encoding='utf-8') as fh:
            return json.load(fh)
    except Exception:
        return None


def write_json(path, data):
    try:
        tmp = path + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as fh:
            json.dump(data, fh)
        os.replace(tmp, path)
    except Exception as err:
        log('write ' + path + ': ' + str(err))


def send_tray_action(action):
    write_json(TRAY_ACTION, {'id': str(uuid.uuid4()), 'action': str(action)})


# --- Colores y tema ------------------------------------------------------------------------

TONES = {
    'blue': (59 / 255, 130 / 255, 246 / 255),
    'green': (22 / 255, 163 / 255, 74 / 255),
    'red': (220 / 255, 38 / 255, 38 / 255),
    'orange': (249 / 255, 115 / 255, 22 / 255),
    'yellow': (234 / 255, 179 / 255, 8 / 255),
    'gray': (107 / 255, 114 / 255, 128 / 255),
}


def rgb(r, g, b):
    return (r / 255.0, g / 255.0, b / 255.0)


def is_dark():
    try:
        source = Gio.SettingsSchemaSource.get_default()
        if source is not None and source.lookup('org.gnome.desktop.interface', True) is not None:
            st = Gio.Settings.new('org.gnome.desktop.interface')
            if 'dark' in st.get_string('color-scheme'):
                return True
            if 'dark' in st.get_string('gtk-theme').lower():
                return True
    except Exception:
        pass
    try:
        gs = Gtk.Settings.get_default()
        return bool(gs.get_property('gtk-application-prefer-dark-theme')) or 'dark' in (gs.get_property('gtk-theme-name') or '').lower()
    except Exception:
        return False


def palette():
    if is_dark():
        return {'bg': rgb(32, 33, 36), 'card': rgb(46, 48, 52), 'text': rgb(243, 244, 246), 'sub': rgb(156, 163, 175),
                'line': rgb(68, 70, 75), 'track': rgb(75, 78, 84), 'link': rgb(129, 140, 248), 'btn': rgb(79, 70, 229)}
    return {'bg': rgb(255, 255, 255), 'card': rgb(243, 244, 246), 'text': rgb(17, 24, 39), 'sub': rgb(107, 114, 128),
            'line': rgb(209, 213, 219), 'track': rgb(222, 225, 230), 'link': rgb(79, 70, 229), 'btn': rgb(79, 70, 229)}


PAL = palette()


# --- Dibujo --------------------------------------------------------------------------------

def rounded(cr, x, y, w, h, r):
    r = min(r, w / 2.0, h / 2.0)
    cr.new_sub_path()
    cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    cr.close_path()


def text(cr, s, x, y, w, size, bold=False, color=None, align='left'):
    layout = PangoCairo.create_layout(cr)
    layout.set_font_description(Pango.FontDescription.from_string('Sans ' + ('Bold ' if bold else '') + str(size)))
    layout.set_width(int(w * Pango.SCALE))
    layout.set_ellipsize(Pango.EllipsizeMode.END)
    layout.set_single_paragraph_mode(True)
    layout.set_alignment({'left': Pango.Alignment.LEFT, 'center': Pango.Alignment.CENTER, 'right': Pango.Alignment.RIGHT}[align])
    layout.set_text(s or '', -1)
    cr.set_source_rgb(*(color or PAL['text']))
    cr.move_to(x, y)
    PangoCairo.show_layout(cr, layout)


def draw_icon(cr, cx, cy, r, icon, col):
    cr.set_source_rgb(*col)
    cr.set_line_width(max(2.0, r * 0.16))
    cr.set_line_cap(cairo.LINE_CAP_ROUND)
    cr.set_line_join(cairo.LINE_JOIN_ROUND)
    k = r * 0.42
    if icon == 'checkmark':
        cr.move_to(cx - k, cy + 0.0); cr.line_to(cx - k * 0.25, cy + k * 0.75); cr.line_to(cx + k, cy - k * 0.7); cr.stroke()
    elif icon == 'arrow.up':
        cr.move_to(cx, cy + k); cr.line_to(cx, cy - k); cr.stroke()
        cr.move_to(cx - k * 0.8, cy - k * 0.2); cr.line_to(cx, cy - k); cr.line_to(cx + k * 0.8, cy - k * 0.2); cr.stroke()
    elif icon == 'magnifyingglass':
        cr.arc(cx - k * 0.15, cy - k * 0.15, k * 0.7, 0, 2 * math.pi); cr.stroke()
        cr.move_to(cx + k * 0.38, cy + k * 0.38); cr.line_to(cx + k, cy + k); cr.stroke()
    elif icon == 'pause.fill':
        cr.rectangle(cx - k * 0.7, cy - k, k * 0.55, k * 2); cr.rectangle(cx + k * 0.15, cy - k, k * 0.55, k * 2); cr.fill()
    elif icon == 'exclamationmark':
        cr.move_to(cx, cy - k); cr.line_to(cx, cy + k * 0.2); cr.stroke()
        cr.arc(cx, cy + k * 0.78, r * 0.09, 0, 2 * math.pi); cr.fill()
    elif icon == 'xmark':
        cr.move_to(cx - k * 0.8, cy - k * 0.8); cr.line_to(cx + k * 0.8, cy + k * 0.8); cr.stroke()
        cr.move_to(cx + k * 0.8, cy - k * 0.8); cr.line_to(cx - k * 0.8, cy + k * 0.8); cr.stroke()
    else:
        rounded(cr, cx - k, cy - k * 0.2, k * 2, k * 1.1, 2); cr.stroke()
        cr.rectangle(cx - k * 0.6, cy - k * 0.9, k * 1.2, k * 0.7); cr.stroke()


def draw_ring(cr, cx, cy, r, pct, tone, icon):
    col = TONES.get(tone or 'gray', TONES['gray'])
    cr.set_line_width(3.0)
    cr.set_source_rgb(*PAL['track'])
    cr.arc(cx, cy, r, 0, 2 * math.pi)
    cr.stroke()
    p = float(pct or 0)
    if p > 0:
        cr.set_source_rgb(*col)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.arc(cx, cy, r, -math.pi / 2, -math.pi / 2 + 2 * math.pi * min(100.0, max(3.0, p)) / 100.0)
        cr.stroke()
    if icon:
        draw_icon(cr, cx, cy, r, icon, col)
    elif p > 0:
        text(cr, str(int(p)), cx - r, cy - 8, r * 2, 8, True, PAL['text'], 'center')


# --- Ventanas flotantes (sin foco, sin bordes del sistema) ---------------------------------

def workarea():
    display = Gdk.Display.get_default()
    mon = display.get_primary_monitor() or display.get_monitor(0)
    return mon.get_workarea()


class Overlay(Gtk.Window):
    def __init__(self, w, h):
        Gtk.Window.__init__(self, type=Gtk.WindowType.POPUP)
        self.set_app_paintable(True)
        visual = self.get_screen().get_rgba_visual()
        if visual is not None:
            self.set_visual(visual)
        self.set_decorated(False)
        self.set_skip_taskbar_hint(True)
        self.set_keep_above(True)
        self.set_accept_focus(False)
        self.w, self.h = w, h
        self.area = Gtk.DrawingArea()
        self.area.set_size_request(w, h)
        self.area.add_events(Gdk.EventMask.BUTTON_PRESS_MASK)
        self.area.connect('draw', self._draw)
        self.area.connect('button-press-event', self._press)
        self.add(self.area)
        self.hits = []  # (x, y, w, h, callback)

    def resize_to(self, w, h):
        self.w, self.h = w, h
        self.area.set_size_request(w, h)
        self.resize(w, h)

    def place(self, y_extra=0):
        wa = workarea()
        self.move(wa.x + wa.width - self.w - 16, wa.y + 12 + y_extra)

    def contains_pointer(self):
        try:
            _screen, x, y, _mask = Gdk.Display.get_default().get_pointer()
            ox, oy = self.get_position()
            return ox <= x <= ox + self.w and oy <= y <= oy + self.h
        except Exception:
            return True

    def _frame(self, cr):
        cr.set_operator(cairo.OPERATOR_SOURCE)
        cr.set_source_rgba(0, 0, 0, 0)
        cr.paint()
        cr.set_operator(cairo.OPERATOR_OVER)
        rounded(cr, 0.5, 0.5, self.w - 1, self.h - 1, 14)
        cr.set_source_rgb(*PAL['bg'])
        cr.fill_preserve()
        cr.set_source_rgb(*PAL['line'])
        cr.set_line_width(1)
        cr.stroke()

    def _draw(self, _widget, cr):
        self.hits = []
        self._frame(cr)
        try:
            self.paint(cr)
        except Exception:
            log('paint: ' + traceback.format_exc())
        return False

    def _press(self, _widget, event):
        for x, y, w, h, cb in reversed(self.hits):
            if x <= event.x <= x + w and y <= event.y <= y + h:
                try:
                    cb()
                except Exception:
                    log('click: ' + traceback.format_exc())
                return True
        return False

    def paint(self, cr):
        pass


# --- Ventanita de progreso / avisos / preguntas ----------------------------------------------

class MessageWindow(Overlay):
    BASE_H = 104
    IMG_H = 180

    def __init__(self):
        Overlay.__init__(self, 360, self.BASE_H)
        self.s = None
        self.dismissed = 0
        self.shown_at = 0
        self.pixbuf = None
        self.pixbuf_path = None
        self.pulse = 0.0

    def closable(self):
        s = self.s or {}
        return (not s.get('prompt')) or s.get('closeAt') is not None

    def hide_now(self):
        self.dismissed = self.shown_at
        self.hide()

    def close_x(self):
        s = self.s or {}
        if s.get('prompt') and not self.closable():
            write_json(RESPONSE, {'id': s['prompt']['id'], 'action': 'dismiss'})
        elif s.get('kind') and not s.get('prompt'):
            write_json(RESPONSE, {'id': str(uuid.uuid4()), 'action': 'close-kind', 'kind': str(s['kind'])})
        self.hide_now()

    def answer(self, action_id):
        s = self.s or {}
        if s.get('prompt'):
            write_json(RESPONSE, {'id': s['prompt']['id'], 'action': str(action_id)})
        self.hide_now()

    def load_image(self, path):
        if path == self.pixbuf_path:
            return
        self.pixbuf_path = path
        self.pixbuf = None
        if path and os.path.exists(path):
            try:
                self.pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(path, 332, self.IMG_H, True)
            except Exception:
                self.pixbuf = None

    def update(self, s):
        self.s = s
        self.shown_at = s.get('updated', 0)
        self.load_image(s.get('image'))
        h = self.BASE_H + (self.IMG_H + 10 if self.pixbuf else 0)
        if s.get('prompt'):
            h = max(h, 112 + (self.IMG_H + 10 if self.pixbuf else 0))
        self.resize_to(360, h)
        self.place()
        if not self.get_visible():
            self.show_all()
        self.area.queue_draw()

    def paint(self, cr):
        s = self.s or {}
        w = self.w
        tone = s.get('tone')
        title_col = {'error': rgb(185, 28, 28), 'success': rgb(4, 120, 87)}.get(tone, PAL['text'])
        text(cr, s.get('app', ''), 14, 10, w - 60, 8, False, PAL['sub'])
        text(cr, s.get('title', ''), 14, 28, w - 56, 10, True, title_col)
        text(cr, s.get('text', ''), 14, 50, w - 28, 9, False, PAL['sub'])
        y = 76
        if self.pixbuf:
            Gdk.cairo_set_source_pixbuf(cr, self.pixbuf, 14 + (332 - self.pixbuf.get_width()) / 2.0, y)
            cr.paint()
            y += self.IMG_H + 10
        prompt = s.get('prompt')
        if prompt:
            x = w - 14
            for a in reversed(prompt.get('actions', [])):
                bw = max(96, 14 + 8 * len(a.get('label', '')))
                x -= bw
                rounded(cr, x, y - 6, bw, 30, 6)
                cr.set_source_rgb(*PAL['btn'])
                cr.fill()
                text(cr, a.get('label', ''), x, y + 1, bw, 9, True, rgb(255, 255, 255), 'center')
                self.hits.append((x, y - 6, bw, 30, (lambda aid=a.get('id'): self.answer(aid))))
                x -= 8
        elif s.get('bar'):
            bw = w - 28
            rounded(cr, 14, y + 2, bw, 8, 4)
            cr.set_source_rgb(*PAL['track'])
            cr.fill()
            pct = s.get('pct')
            col = TONES.get('blue')
            if pct is None:
                self.pulse = (self.pulse + 0.04) % 1.0
                seg = bw * 0.3
                px = 14 + (bw - seg) * (0.5 - 0.5 * math.cos(self.pulse * 2 * math.pi))
                rounded(cr, px, y + 2, seg, 8, 4)
            else:
                rounded(cr, 14, y + 2, max(8.0, bw * pct / 100.0), 8, 4)
            cr.set_source_rgb(*col)
            cr.fill()
        # La X para cerrar.
        text(cr, 'x', w - 30, 6, 22, 11, False, PAL['sub'], 'center')
        self.hits.append((w - 30, 4, 24, 24, self.close_x))
        # Un click en el resto la oculta (si se puede cerrar).
        self.hits.insert(0, (0, 0, w, self.h, lambda: self.hide_now() if self.closable() else None))


# --- Popup con tarjetas y pildora ------------------------------------------------------------

class PopupWindow(Overlay):
    def __init__(self, on_hide):
        Overlay.__init__(self, 360, 200)
        self.p = None
        self.on_hide = on_hide

    def show_popup(self, p):
        self.p = p
        rows = list(p.get('items', []))
        h = 12 + 70 + len(rows) * 64 + (24 if p.get('moreLabel') else 0) + 4 + 34
        self.resize_to(360, h)
        self.place()
        self.show_all()
        self.area.queue_draw()

    def hide_popup(self):
        if self.get_visible():
            self.hide()
        self.on_hide()

    def row_click(self, action):
        self.hide_popup()
        if action:
            send_tray_action(action)

    def link_click(self, action):
        self.hide_popup()
        send_tray_action(action)

    def paint(self, cr):
        p = self.p or {}
        w = self.w
        x0, iw = 12, w - 24
        text(cr, p.get('title', ''), x0 + 2, 12, iw - 4, 11, True, PAL['text'])
        text(cr, p.get('sub', ''), x0 + 2, 36, iw - 4, 9, False, PAL['sub'])
        rows = list(p.get('items', []))
        y = 12
        if rows:
            rounded(cr, x0 + 2, y + 54, iw - 4, 6, 3)
            cr.set_source_rgb(*PAL['track'])
            cr.fill()
            fill = (iw - 4) * max(0.0, min(100.0, float(p.get('pct') or 0))) / 100.0
            if fill >= 6:
                rounded(cr, x0 + 2, y + 54, fill, 6, 3)
                cr.set_source_rgb(*TONES.get(p.get('tone') or 'gray', TONES['gray']))
                cr.fill()
        y += 70
        for it in rows:
            rounded(cr, x0, y, iw, 58, 10)
            cr.set_source_rgb(*PAL['card'])
            cr.fill()
            draw_ring(cr, x0 + 29, y + 29, 17, it.get('pct'), it.get('tone'), it.get('icon'))
            text(cr, it.get('title', ''), x0 + 58, y + 9, iw - 68, 10, True, PAL['text'])
            text(cr, it.get('sub', ''), x0 + 58, y + 31, iw - 68, 9, False, PAL['sub'])
            self.hits.append((x0, y, iw, 58, (lambda a=it.get('action'): self.row_click(a))))
            y += 64
        if p.get('moreLabel'):
            text(cr, p.get('moreLabel'), x0 + 2, y, iw - 4, 9, False, PAL['sub'])
            y += 24
        y += 4
        if p.get('monitor'):
            text(cr, p.get('monitor'), x0 + 2, y + 3, 150, 9, False, PAL['link'])
            self.hits.append((x0, y, 150, 22, (lambda: self.link_click('queue'))))
        if p.get('settings'):
            text(cr, p.get('settings'), w - 12 - 150, y + 3, 148, 9, False, PAL['link'], 'right')
            self.hits.append((w - 12 - 150, y, 150, 22, (lambda: self.link_click('settings'))))


class PillWindow(Overlay):
    def __init__(self, on_dismiss):
        Overlay.__init__(self, 340, 66)
        self.pl = None
        self.on_dismiss = on_dismiss

    def paint(self, cr):
        pl = self.pl or {}
        draw_ring(cr, 14 + 22, 11 + 22, 19, pl.get('pct'), pl.get('tone'), pl.get('icon'))
        text(cr, pl.get('title', ''), 68, 12, self.w - 104, 10, True, PAL['text'])
        text(cr, pl.get('sub', ''), 68, 36, self.w - 104, 9, False, PAL['sub'])
        text(cr, 'x', self.w - 30, 6, 22, 11, False, PAL['sub'], 'center')
        self.hits.append((0, 0, self.w, self.h, self.open_action))
        self.hits.append((self.w - 30, 4, 24, 24, self.dismiss))

    def open_action(self):
        a = (self.pl or {}).get('action')
        self.dismiss()
        if a:
            send_tray_action(a)

    def dismiss(self):
        self.on_dismiss(str((self.pl or {}).get('id', '')))
        self.hide()


# --- Icono de la bandeja ---------------------------------------------------------------------

def make_icon(state, badge, live, frame):
    key = '%s|%s|%s|%s|%s' % (state, badge, (live or {}).get('tone'), int(float((live or {}).get('pct') or 0) / 5), frame if live and not (live or {}).get('pct') else 0)
    name = 'hexprint-agent-' + hashlib.md5(key.encode()).hexdigest()[:12]
    path = os.path.join(ICON_DIR, name + '.png')
    if os.path.exists(path):
        return name
    os.makedirs(ICON_DIR, exist_ok=True)
    size = 48
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, size, size)
    cr = cairo.Context(surf)
    cr.scale(size / 32.0, size / 32.0)
    rounded(cr, 0, 0, 32, 32, 7)
    cr.set_source_rgb(*rgb(79, 70, 229))
    cr.fill()
    cr.set_source_rgb(1, 1, 1)
    cr.set_line_width(1.8)
    cr.set_line_cap(cairo.LINE_CAP_ROUND)
    cr.set_line_join(cairo.LINE_JOIN_ROUND)
    cr.move_to(25, 10.5); cr.line_to(16, 6); cr.line_to(7, 10.5); cr.line_to(7, 21.5); cr.line_to(16, 26); cr.line_to(25, 21.5); cr.close_path(); cr.stroke()
    cr.move_to(7, 10.5); cr.line_to(16, 15); cr.line_to(25, 10.5); cr.stroke()
    cr.move_to(16, 15); cr.line_to(16, 26); cr.stroke()
    if live and state not in ('paused', 'error'):
        cr.arc(22, 22, 10, 0, 2 * math.pi); cr.set_source_rgb(1, 1, 1); cr.fill()
        cr.set_line_width(3.4)
        cr.set_source_rgb(*rgb(209, 213, 219)); cr.arc(22, 22, 7, 0, 2 * math.pi); cr.stroke()
        cr.set_source_rgb(*TONES.get(live.get('tone') or 'blue', TONES['blue']))
        pct = float(live.get('pct') or 0)
        if pct > 0:
            cr.arc(22, 22, 7, -math.pi / 2, -math.pi / 2 + 2 * math.pi * min(100.0, max(3.0, pct)) / 100.0)
        else:
            a0 = frame * math.pi / 4.0
            cr.arc(22, 22, 7, a0, a0 + 1.7)
        cr.stroke()
    elif state == 'paused':
        cr.arc(22, 22, 10, 0, 2 * math.pi); cr.set_source_rgb(1, 1, 1); cr.fill()
        cr.arc(22, 22, 8, 0, 2 * math.pi); cr.set_source_rgb(*rgb(245, 158, 11)); cr.fill()
        cr.set_source_rgb(1, 1, 1); cr.rectangle(18.5, 18.5, 3, 7); cr.rectangle(23.5, 18.5, 3, 7); cr.fill()
    elif state == 'error':
        cr.arc(22, 22, 10, 0, 2 * math.pi); cr.set_source_rgb(1, 1, 1); cr.fill()
        cr.arc(22, 22, 8, 0, 2 * math.pi); cr.set_source_rgb(*rgb(220, 38, 38)); cr.fill()
        cr.set_source_rgb(1, 1, 1); cr.rectangle(20.7, 17.5, 2.6, 6); cr.fill(); cr.arc(22, 26.2, 1.6, 0, 2 * math.pi); cr.fill()
    if badge and int(badge) > 0:
        cr.arc(24, 8, 8, 0, 2 * math.pi); cr.set_source_rgb(1, 1, 1); cr.fill()
        cr.arc(24, 8, 6.8, 0, 2 * math.pi); cr.set_source_rgb(*rgb(220, 38, 38)); cr.fill()
        cr.set_source_rgb(1, 1, 1)
        text(cr, '9+' if int(badge) > 9 else str(int(badge)), 16, 1.6, 16, 6, True, (1, 1, 1), 'center')
    surf.write_to_png(path)
    return name


class App:
    def __init__(self):
        self.msg = MessageWindow()
        self.popup = PopupWindow(self.after_popup_hidden)
        self.pill = PillWindow(self.dismiss_pill)
        self.pill_dismissed = ''
        self.pill_key = ''
        self.popup_key = ''
        self.popup_data = None
        self.popup_hidden_at = 0
        self.menu_key = None
        self.spin = 0
        self.icon_key = None
        self.indicator = None
        if Indicator is not None:
            try:
                self.indicator = Indicator.Indicator.new('hexprint-agent', 'hexprint-agent-init', Indicator.IndicatorCategory.APPLICATION_STATUS)
                self.indicator.set_status(Indicator.IndicatorStatus.PASSIVE)
                os.makedirs(ICON_DIR, exist_ok=True)
                self.indicator.set_icon_theme_path(ICON_DIR)
            except Exception:
                log('indicator: ' + traceback.format_exc())
                self.indicator = None
        else:
            log('AppIndicator is not installed: no tray icon (popups still work)')
        GLib.timeout_add(250, self.tick)
        GLib.timeout_add(80, self.watch_outside)

    # -- popup / pildora
    def after_popup_hidden(self):
        self.popup_hidden_at = time.time()

    def dismiss_pill(self, pid):
        self.pill_dismissed = pid

    def open_popup(self):
        if self.popup_data is None:
            return
        self.pill.hide()
        self.popup.show_popup(self.popup_data)

    def watch_outside(self):
        try:
            if self.popup.get_visible():
                _s, _x, _y, mask = Gdk.Display.get_default().get_pointer()
                if (mask & (Gdk.ModifierType.BUTTON1_MASK | Gdk.ModifierType.BUTTON3_MASK)) and not self.popup.contains_pointer():
                    self.popup.hide_popup()
        except Exception:
            pass
        return True

    # -- menu del icono
    def build_menu(self, items):
        menu = Gtk.Menu()
        first = Gtk.MenuItem(label='Ver actividad')
        first.connect('activate', lambda _i: GLib.idle_add(self.open_popup))
        menu.append(first)
        menu.append(Gtk.SeparatorMenuItem())
        self.fill_menu(menu, items)
        menu.show_all()
        return menu

    def fill_menu(self, menu, items):
        for it in items or []:
            if it.get('separator'):
                menu.append(Gtk.SeparatorMenuItem())
                continue
            mi = Gtk.MenuItem(label=str(it.get('label', '')))
            if it.get('children'):
                sub = Gtk.Menu()
                self.fill_menu(sub, it['children'])
                mi.set_submenu(sub)
            elif it.get('id'):
                mi.connect('activate', lambda _i, a=it['id']: send_tray_action(a))
            if it.get('disabled'):
                mi.set_sensitive(False)
            menu.append(mi)

    # -- una vuelta
    def tick(self):
        try:
            self.step()
        except Exception:
            log('tick: ' + traceback.format_exc())
        return True

    def step(self):
        now = now_ms()
        t = read_json(TRAY)
        fresh = bool(t) and (now - int(t.get('alive', 0))) < 60000
        if fresh and OWNER and int(t.get('pid', 0)) != OWNER:
            Gtk.main_quit()
            return
        if self.indicator is not None:
            self.update_tray(t if fresh else None)
        if fresh:
            self.update_modern(t, now)
        s = read_json(STATE)
        idle = (not s) or ((not s.get('prompt') or s.get('closeAt') is not None) and (now - int(s.get('updated', 0))) > 60000)
        if idle and not fresh:
            Gtk.main_quit()
            return
        if idle:
            self.msg.hide()
            return
        closed = s.get('closeAt') is not None and now >= int(s['closeAt'])
        if closed or int(s.get('updated', 0)) <= self.msg.dismissed:
            self.msg.hide()
            return
        self.msg.update(s)

    def update_tray(self, t):
        if t is None:
            self.indicator.set_status(Indicator.IndicatorStatus.PASSIVE)
            return
        state = t.get('icon') or 'idle'
        live = t.get('live')
        spins = state == 'busy' or (live and not float(live.get('pct') or 0))
        self.spin = (self.spin + 1) % 8 if spins else 0
        name = make_icon(state, t.get('badge') or 0, live, self.spin)
        key = name
        if key != self.icon_key:
            self.icon_key = key
            self.indicator.set_icon_full(name, str(t.get('status', '')))
        self.indicator.set_title(str(t.get('app', 'HexPrint Agent')))
        mk = json.dumps(t.get('menu'), sort_keys=True)
        if mk != self.menu_key:
            self.menu_key = mk
            self.indicator.set_menu(self.build_menu(t.get('menu')))
        self.indicator.set_status(Indicator.IndicatorStatus.ACTIVE)

    def update_modern(self, t, now):
        p = t.get('popup')
        key = json.dumps(p, sort_keys=True) if p else ''
        if key != self.popup_key:
            self.popup_key = key
            self.popup_data = p
            if self.popup.get_visible():
                if p:
                    self.popup.show_popup(p)
                else:
                    self.popup.hide_popup()
        pl = t.get('pill')
        if not pl:
            self.pill_dismissed = ''
        show = bool(pl) and str(pl.get('id', '')) != self.pill_dismissed and (not pl.get('until') or now < float(pl['until'])) and not self.popup.get_visible()
        if show:
            pk = json.dumps(pl, sort_keys=True)
            if pk != self.pill_key:
                self.pill_key = pk
                self.pill.pl = pl
                self.pill.area.queue_draw()
            wa_extra = (self.msg.h + 8) if self.msg.get_visible() else 0
            self.pill.place(wa_extra)
            if not self.pill.get_visible():
                self.pill.show_all()
        elif self.pill.get_visible():
            self.pill.hide()


def main():
    try:
        App()
        Gtk.main()
    except Exception:
        log('fatal: ' + traceback.format_exc())
        sys.exit(1)


main()
`;
