#!/usr/bin/env -S gjs -m
// Records on GNOME (Wayland) without a permission prompt, holding the D-Bus connection for the
// whole run: GNOME ties a recording to the connection that started it, so a one-shot
// `gdbus call` gets a cut-off file. Runs on gjs, which every GNOME Shell has (Shell's own
// Screencast service is `gjs -m`). Started by src/core/screencast.ts. Two backends:
//
//   window  org.gnome.Mutter.ScreenCast RecordWindow: the focused window only (no top bar, no
//           notifications), through PipeWire into an in-process GStreamer pipeline, scaled down
//           to about logical size and written as Matroska (readable while it grows, and still
//           readable when the process is killed).
//   screen  org.gnome.Shell.Screencast: the whole screen, GNOME's own encoder (MP4 on GNOME 51).
//
//   Every mode takes [--bus <address>] [--runtime-dir <dir>]: Orca's plugin worker runs with a
//   stripped environment, so the caller passes the session bus address and XDG_RUNTIME_DIR
//   (which pipewiresrc needs to find PipeWire) instead of relying on inherited variables.
//
//   gjs -m gnome-screencast.js --check
//       One JSON line: {"event":"check","window":{"supported","reason","encoder"},
//       "screen":{"supported","reason"}}. Exit 0.
//   gjs -m gnome-screencast.js --backend window|screen --file <path without extension>
//       [--fps 30] [--max-seconds 120] [--watch <dir>] [--encoder auto|openh264|vp8]
//       [--max-width 2048]
//       Prints {"event":"started","file":<real path>,"at":<ms of video time 0>,...} once frames
//       flow, then stops on SIGTERM, SIGINT or SIGHUP, after --max-seconds, when --watch
//       disappears, or when GNOME ends the stream. Stopping finalizes the file, prints
//       {"event":"stopped","reason","ok","file","at","cpuMs"} and exits 0 (1 on failure).
//       Failures before start print {"event":"error","message":...} and exit 1; when GNOME
//       refuses because the screen is locked the line also has "code":"locked".
//
// SIGKILL (measured on GNOME 51): nothing here runs, but the D-Bus connection closes with the
// process and GNOME ends the recording itself; nothing keeps recording. screen: Shell finalized
// the MP4 anyway (playable). window: Mutter closes the session; the Matroska file keeps every
// frame written so far (readable, no duration index). SIGTERM is still the clean stop.

import Gio from 'gi://Gio'
import GLib from 'gi://GLib'
import System, { programArgs } from 'system'

const SHELL = 'org.gnome.Shell.Screencast'
const SHELL_PATH = '/org/gnome/Shell/Screencast'
const MUTTER = 'org.gnome.Mutter.ScreenCast'
const MUTTER_PATH = '/org/gnome/Mutter/ScreenCast'

function emit(obj) {
  print(JSON.stringify(obj))
}

function arg(name, fallback) {
  const i = programArgs.indexOf(name)
  return i >= 0 && i + 1 < programArgs.length ? programArgs[i + 1] : fallback
}

function fail(message, code = undefined) {
  emit({ event: 'error', message, ...(code ? { code } : {}) })
  System.exit(1)
}

// Before anything reads them (GStreamer's pipewiresrc reads XDG_RUNTIME_DIR).
const runtimeDir = arg('--runtime-dir', null)
if (runtimeDir && !GLib.getenv('XDG_RUNTIME_DIR')) GLib.setenv('XDG_RUNTIME_DIR', runtimeDir, true)
const busAddress = arg('--bus', null)
if (busAddress && !GLib.getenv('DBUS_SESSION_BUS_ADDRESS')) GLib.setenv('DBUS_SESSION_BUS_ADDRESS', busAddress, true)

function cpuMs() {
  try {
    const [, bytes] = GLib.file_get_contents('/proc/self/stat')
    const fields = new TextDecoder().decode(bytes).split(') ')[1].split(' ')
    return Math.round(((Number(fields[11]) + Number(fields[12])) * 1000) / 100)
  } catch {
    return null
  }
}

let bus
try {
  bus = busAddress
    ? Gio.DBusConnection.new_for_address_sync(busAddress, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, null, null)
    : Gio.bus_get_sync(Gio.BusType.SESSION, null)
} catch (e) {
  const reason = `no D-Bus session bus: ${e.message}`
  if (programArgs.includes('--check')) {
    emit({ event: 'check', window: { supported: false, reason }, screen: { supported: false, reason } })
    System.exit(0)
  }
  fail(reason)
}

function call(name, path, iface, method, params, replyType, timeoutMs = 15000) {
  const reply = bus.call_sync(name, path, iface, method, params, replyType ? new GLib.VariantType(replyType) : null, Gio.DBusCallFlags.NONE, timeoutMs, null)
  return reply ? reply.deepUnpack() : []
}

function getProp(name, path, iface, prop) {
  const [v] = call(name, path, 'org.freedesktop.DBus.Properties', 'Get', new GLib.Variant('(ss)', [iface, prop]), '(v)', 5000)
  return v.recursiveUnpack()
}

const LOCKED = 'GNOME is not allowing screen recording right now, most likely because the screen is locked.'

/** Whether GNOME's screen shield is up (the lock screen). */
function screenLocked() {
  try {
    const [active] = call('org.gnome.ScreenSaver', '/org/gnome/ScreenSaver', 'org.gnome.ScreenSaver', 'GetActive', null, '(b)', 3000)
    return active === true
  } catch {
    return false
  }
}

/** Fails start with the plain lock reason when that is why GNOME said no, else with `message`. */
function refuse(message) {
  if (/inhibit/i.test(message) || screenLocked()) fail(LOCKED, 'locked')
  fail(message)
}

function screenCheck() {
  try {
    const ok = getProp(SHELL, SHELL_PATH, SHELL, 'ScreencastSupported') === true
    return { supported: ok, reason: ok ? null : 'GNOME Shell reports that screencasts are not supported here' }
  } catch (e) {
    return { supported: false, reason: `GNOME Shell's Screencast service did not answer: ${e.message}` }
  }
}

let Gst = null
async function loadGst() {
  if (Gst) return Gst
  try {
    Gst = (await import('gi://Gst?version=1.0')).default
    Gst.init(null)
    return Gst
  } catch {
    return null
  }
}

/**
 * Measured on GNOME 51 (12 threads), 1536x960 at up to 30 fps: openh264 at about 65-80 % of one
 * core and about 30 KB/s; vp8 slightly more CPU and about 3.5x the bytes. openh264 first.
 */
const ENCODERS = {
  openh264: { ext: 'mkv', chain: (fps) => `openh264enc usage-type=screen complexity=low rate-control=bitrate bitrate=6000000 gop-size=${fps * 2} multi-thread=4 ! h264parse` },
  vp8: { ext: 'mkv', chain: () => 'vp8enc deadline=1 cpu-used=16 threads=4 end-usage=cbr target-bitrate=6000000 keyframe-max-dist=60' },
}

async function windowCheck(want = 'auto') {
  const G = await loadGst()
  if (!G) return { supported: false, reason: 'GStreamer is not available to gjs (gi://Gst)' }
  for (const el of ['pipewiresrc', 'videoconvertscale', 'matroskamux']) {
    if (!G.ElementFactory.find(el)) return { supported: false, reason: `GStreamer has no ${el} element` }
  }
  const names = want === 'auto' ? ['openh264', 'vp8'] : [want]
  const encoder = names.find((n) => ENCODERS[n] && G.ElementFactory.find(n === 'openh264' ? 'openh264enc' : 'vp8enc'))
  if (!encoder) return { supported: false, reason: `GStreamer has no ${names.join(' or ')} encoder` }
  if (encoder === 'openh264' && !G.ElementFactory.find('h264parse')) return { supported: false, reason: 'GStreamer has no h264parse element' }
  try {
    getProp(MUTTER, MUTTER_PATH, MUTTER, 'Version')
  } catch (e) {
    return { supported: false, reason: `Mutter's ScreenCast service did not answer: ${e.message}` }
  }
  return { supported: true, reason: null, encoder }
}

if (programArgs.includes('--check')) {
  emit({ event: 'check', window: await windowCheck(), screen: screenCheck() })
  System.exit(0)
}

const backend = arg('--backend', 'screen')
const fileArg = arg('--file', null)
const fps = Math.max(1, Math.min(60, Math.round(Number(arg('--fps', '30'))) || 30))
const maxSeconds = Math.max(1, Number(arg('--max-seconds', '120')) || 120)
const watch = arg('--watch', null)
const maxWidth = Math.max(320, Number(arg('--max-width', '2048')) || 2048)

if (!fileArg || !fileArg.startsWith('/')) fail('--file must be an absolute path')
if (backend !== 'window' && backend !== 'screen') fail('--backend must be window or screen')

const loop = new GLib.MainLoop(null, false)
let used = fileArg
let stopping = false
let exitCode = 0
/** Backend-specific: finalizes the file; returns an error message or null. */
let finish = () => null

function stop(reason, error = null) {
  if (stopping) return GLib.SOURCE_REMOVE
  stopping = true
  finish((err) => {
    error = error ?? err
    if (error) exitCode = 1
    emit({ event: 'stopped', reason, ok: !error, file: used, at: Date.now(), cpuMs: cpuMs(), ...(error ? { message: error } : {}) })
    loop.quit()
  })
  return GLib.SOURCE_REMOVE
}

function watchName(name, what) {
  Gio.bus_watch_name_on_connection(bus, name, Gio.BusNameWatcherFlags.NONE, null, () => {
    if (!stopping) stop('service_gone', `${what} went away`)
  })
}

// ------------------------------------------------------------------ screen backend

async function startScreen() {
  const check = screenCheck()
  if (!check.supported) fail(check.reason)
  bus.signal_subscribe(SHELL, SHELL, 'Error', SHELL_PATH, null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
    const [name, message] = params.deepUnpack()
    stop('gnome_error', `GNOME reported ${name}: ${message}`)
  })
  watchName(SHELL, "GNOME Shell's Screencast service")
  let ok = false
  try {
    const opts = { framerate: new GLib.Variant('i', fps), 'draw-cursor': new GLib.Variant('b', true) }
    ;[ok, used] = call(SHELL, SHELL_PATH, SHELL, 'Screencast', new GLib.Variant('(sa{sv})', [fileArg, opts]), '(bs)')
  } catch (e) {
    refuse(`Screencast failed: ${e.message}`)
  }
  if (!ok) refuse('GNOME refused to start a screencast (is another recording running?)')
  used = used || fileArg
  finish = (done) => {
    try {
      const [stopped] = call(SHELL, SHELL_PATH, SHELL, 'StopScreencast', null, '(b)', 30000)
      done(stopped ? null : 'StopScreencast answered false')
    } catch (e) {
      done(`StopScreencast failed: ${e.message}`)
    }
  }
  emit({ event: 'started', backend, file: used, fps, at: Date.now() })
}

// ------------------------------------------------------------------ window backend

async function startWindow() {
  const check = await windowCheck(arg('--encoder', 'auto'))
  if (!check.supported) fail(check.reason)
  const enc = ENCODERS[check.encoder]
  used = `${fileArg}.${enc.ext}`
  let session
  let stream
  try {
    ;[session] = call(MUTTER, MUTTER_PATH, MUTTER, 'CreateSession', new GLib.Variant('(a{sv})', [{}]), '(o)')
    // No window-id: Mutter records the window that has focus right now.
    ;[stream] = call(MUTTER, session, `${MUTTER}.Session`, 'RecordWindow', new GLib.Variant('(a{sv})', [{ 'cursor-mode': new GLib.Variant('u', 1) }]), '(o)')
  } catch (e) {
    refuse(`Mutter would not record the focused window: ${e.message}`)
  }
  const stopSession = () => {
    try {
      call(MUTTER, session, `${MUTTER}.Session`, 'Stop', null, null, 5000)
    } catch {
      // already closed
    }
  }
  bus.signal_subscribe(MUTTER, `${MUTTER}.Session`, 'Closed', session, null, Gio.DBusSignalFlags.NONE, () => {
    if (!stopping) stop('stream_closed', null)
  })
  watchName(MUTTER, "Mutter's ScreenCast service")
  const node = await new Promise((resolve) => {
    const id = bus.signal_subscribe(MUTTER, `${MUTTER}.Stream`, 'PipeWireStreamAdded', stream, null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _sig, params) => {
      bus.signal_unsubscribe(id)
      resolve(params.deepUnpack()[0])
    })
    try {
      call(MUTTER, session, `${MUTTER}.Session`, 'Start', null, null)
    } catch (e) {
      resolve(null)
    }
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5000, () => {
      resolve(null)
      return GLib.SOURCE_REMOVE
    })
  })
  if (node === null) {
    stopSession()
    fail('Mutter did not offer a PipeWire stream within 5 s')
  }
  let size = null
  try {
    size = getProp(MUTTER, stream, `${MUTTER}.Stream`, 'Parameters').size
  } catch {
    // older Mutter: keep the stream's own size
  }
  // HiDPI windows arrive at a whole-number multiple of their logical size (3072x1920 for
  // 1536x960 at 125 %); halve until the width fits, which lands on about logical size.
  let caps = 'video/x-raw,format=I420'
  if (size) {
    let [w, h] = size
    while (w > maxWidth) {
      w = Math.round(w / 2)
      h = Math.round(h / 2)
    }
    caps += `,width=${w - (w % 2)},height=${h - (h % 2)}`
  }
  const G = Gst
  const desc = [
    `pipewiresrc path=${node} do-timestamp=true keepalive-time=1000`, `video/x-raw,max-framerate=${fps}/1`,
    `videorate max-rate=${fps} drop-only=true`,
    'videoconvertscale name=scale n-threads=4',
    caps,
    'queue max-size-buffers=0 max-size-bytes=0 max-size-time=2000000000 leaky=downstream',
    enc.chain(fps),
    'matroskamux',
    'filesink name=output buffer-mode=unbuffered',
  ].join(' ! ')
  let pipeline
  try {
    pipeline = G.parse_launch(desc)
    pipeline.get_by_name('output').set_property('location', used)
  } catch (e) {
    stopSession()
    fail(`GStreamer pipeline failed: ${e.message}`)
  }
  const pbus = pipeline.get_bus()
  pbus.add_signal_watch()
  let onEos = null
  pbus.connect('message::eos', () => onEos?.())
  pbus.connect('message::error', (_b, msg) => {
    const [err] = msg.parse_error()
    if (onEos) onEos(err.message)
    else if (!started) {
      pipeline.set_state(G.State.NULL)
      stopSession()
      fail(`GStreamer: ${err.message}`)
    } else stop('pipeline_error', `GStreamer: ${err.message}`)
  })
  finish = (done) => {
    let finished = false
    onEos = (err = null) => {
      if (finished) return
      finished = true
      pipeline.set_state(G.State.NULL)
      stopSession()
      done(err)
    }
    pipeline.send_event(G.Event.new_eos())
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15000, () => {
      onEos?.('the recording did not finish within 15 s')
      return GLib.SOURCE_REMOVE
    })
  }
  let started = false
  pipeline.set_state(G.State.PLAYING)
  // Frames flow once the scaler's output is negotiated; that moment is video time 0.
  const scalePad = pipeline.get_by_name('scale').get_static_pad('src')
  const t0 = Date.now()
  await new Promise((resolve) => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10, () => {
      const caps = scalePad.get_current_caps()
      if (caps) {
        const s = caps.get_structure(0)
        const [, w] = s.get_int('width')
        const [, h] = s.get_int('height')
        started = true
        emit({ event: 'started', backend, file: used, fps, width: w, height: h, encoder: check.encoder, source: size, at: Date.now() })
        resolve()
        return GLib.SOURCE_REMOVE
      }
      if (Date.now() - t0 > 5000) {
        pipeline.set_state(G.State.NULL)
        stopSession()
        fail('no frame arrived from the window stream within 5 s')
      }
      return GLib.SOURCE_CONTINUE
    })
  })
}

// ------------------------------------------------------------------ run

if (backend === 'window') await startWindow()
else await startScreen()

async function signalAdd() {
  try {
    const GLibUnix = (await import('gi://GLibUnix')).default
    return (sig, fn) => GLibUnix.signal_add(GLib.PRIORITY_HIGH, sig, fn)
  } catch {
    return (sig, fn) => GLib.unix_signal_add(GLib.PRIORITY_HIGH, sig, fn)
  }
}
const onSignal = await signalAdd()
for (const sig of [15, 2, 1]) onSignal(sig, () => stop('signal'))
GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(maxSeconds * 1000), () => stop('max_seconds'))
if (watch) {
  GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => (GLib.file_test(watch, GLib.FileTest.IS_DIR) ? GLib.SOURCE_CONTINUE : stop('watch_gone')))
}

loop.run()
System.exit(exitCode)
