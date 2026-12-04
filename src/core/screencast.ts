// True video recording on GNOME (Wayland), and cutting one browser tab out of it.
//
// Exported interface (everything else is internal or exported only for tests):
//
//   detectScreencast(run, opts?)
//       -> { ok: true, backend, fallback, reason, gjs, helper } | { ok: false, reason }
//       Which capture backend would be used here and why, or one sentence on why none can.
//         'gnome-window'  Mutter RecordWindow: only the focused window (no top bar, no
//                         notifications), via PipeWire and GStreamer (openh264 or vp8) in the
//                         helper. Preferred.
//         'gnome-screen'  GNOME Shell's Screencast: the whole screen. Used when GStreamer's
//                         pipewiresrc, an encoder, or Mutter's ScreenCast interface is missing.
//
//   startScreencast({ backend, file, fps?, maxSeconds?, watchDir?, log?, timeoutMs?, confirm? }, deps?)
//       -> { backend, pid, file, startedAt, log }
//       Spawns helpers/gnome-screencast.js detached and resolves once frames flow. `file` is an
//       absolute path without extension; the handle's `file` is the real one (`.mkv` for
//       gnome-window, `.mp4` for gnome-screen on GNOME 51). `startedAt` (ms since epoch) is
//       video time 0. The helper stops by itself after `maxSeconds` (default 120) or when
//       `watchDir` (default: the file's folder) disappears.
//       `confirm: { run, still, scale? }`: about a second in, `still()` takes a fresh
//       `orca screenshot` and it is located in the recording so far. A miss stops the
//       recording, deletes it and throws `not_focused` ("Orca was not the focused window").
//       The resolved handle then carries `located` (the hit) for the caller to reuse.
//       Throws `locked` with a plain reason when GNOME refuses because the screen is locked.
//       The helper gets the session bus and XDG_RUNTIME_DIR even when the parent lacks them
//       (Orca's plugin worker has a stripped environment); see `helperEnv`.
//
//   stopScreencast(handle, deps?) -> { file, ok, reason, bytes, cpuMs }
//       SIGTERM, waits for the helper to finalize the file and exit. Safe to call when the
//       helper already stopped on a limit. `reason`: `signal`, `max_seconds`, `watch_gone`,
//       `stream_closed`, `gnome_error`, `pipeline_error`, `service_gone` or `killed`.
//
//   locate(run, { video, still, atMs, scale?, verify?, minScore? })
//       -> { ok: true, x, y, width, height, score, scale, atMs } | { ok: false, reason, score }
//       Finds where `still` (an `orca screenshot`, CSS pixels) appears in the recording around
//       `atMs` (video time; pass the moment just before the screenshot call). `scale` is a hint
//       (the page's devicePixelRatio for gnome-screen); other common scales are searched too,
//       because the window stream is not at device pixels. `verify: { still, atMs }` checks the
//       same rectangle at a second moment. A miss is normal (tab hidden, other workspace,
//       locked screen): never publish anything from a recording without a hit.
//
//   renderScreencast(run, { video, crop, fromMs?, toMs?, captions?, clockStart?, maxWidth?,
//                           fps?, gifFps?, out })
//       -> { mp4: MediaInfo, gif: MediaInfo, warnings }
//       Writes `<out>.mp4` (H.264, yuv420p, faststart) and `<out>.gif` (palettegen/paletteuse).
//       Crop is the first filter, so no uncropped pixel reaches either file. Captions
//       `{ atMs, text }` (video time) show from their time until the next, in the caption bar
//       style of ffmpeg.ts; with `clockStart` the bar's right side shows the wall clock.
//
// Capture sits behind `CaptureBackend` (start, stop, a finalized file), apart from locate and
// render, so an ffmpeg backend (x11grab, avfoundation, gdigrab/ddagrab) can be added later.
//
// Privacy: the raw recording is the whole window or screen. Keep it (and locate's scratch
// frames, which live in a temp folder next to it and are deleted) out of anything published.

import { spawn as nodeSpawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Run } from './types.ts'
import { BAR_COLOR, MUTED_COLOR, TEXT_COLOR, captionLayout, captionLeftText, clockText, stderrTail } from './ffmpeg.ts'

export const HELPER_PATH = fileURLToPath(new URL('../../helpers/gnome-screencast.js', import.meta.url))

export class ScreencastError extends Error {
  code: 'start_failed' | 'start_timeout' | 'locked' | 'not_focused' | 'no_file' | 'invalid' | 'encode_failed'
  constructor(code: ScreencastError['code'], message: string) {
    super(message)
    this.name = 'ScreencastError'
    this.code = code
  }
}

// ------------------------------------------------------------------ detection

export type BackendId = 'gnome-window' | 'gnome-screen'

export type ScreencastAvailability =
  | { ok: true; backend: BackendId; fallback: BackendId | null; reason: string; gjs: string; helper: string }
  | { ok: false; reason: string }

type Check = { supported?: boolean; reason?: string | null; encoder?: string }

type Env = Record<string, string | undefined>

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/**
 * Where the user's session bus and runtime folder are. Orca's plugin worker runs with a
 * stripped environment (on GNOME 51 it lacked XDG_SESSION_TYPE, XDG_CURRENT_DESKTOP and
 * WAYLAND_DISPLAY), so missing values fall back to systemd's per-user defaults:
 * `/run/user/<uid>` and `unix:path=/run/user/<uid>/bus`.
 */
export function sessionPaths(env: Env, uid: number | null = currentUid()): { runtimeDir: string | null; bus: string | null } {
  const runtimeDir = env.XDG_RUNTIME_DIR || (uid === null ? null : `/run/user/${uid}`)
  const bus = env.DBUS_SESSION_BUS_ADDRESS || (runtimeDir ? `unix:path=${runtimeDir}/bus` : null)
  return { runtimeDir, bus }
}

/** The helper's environment: the parent's, plus the session bus and runtime folder it needs. */
export function helperEnv(env: Env, uid: number | null = currentUid()): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v
  const { runtimeDir, bus } = sessionPaths(env, uid)
  if (runtimeDir) out.XDG_RUNTIME_DIR = runtimeDir
  if (bus) out.DBUS_SESSION_BUS_ADDRESS = bus
  return out
}

function sessionArgs(env: Env, uid: number | null): string[] {
  const { runtimeDir, bus } = sessionPaths(env, uid)
  return [...(bus ? ['--bus', bus] : []), ...(runtimeDir ? ['--runtime-dir', runtimeDir] : [])]
}

/**
 * Environment variables only rule out what they say plainly (another OS, an X11 session,
 * another desktop). Unset variables decide nothing: the helper asks the session bus whether
 * GNOME's recorders answer.
 */
export async function detectScreencast(
  run: Run,
  o: { platform?: string; env?: Env; uid?: number | null; gjsBin?: string; helper?: string } = {}
): Promise<ScreencastAvailability> {
  const platform = o.platform ?? process.platform
  const env = o.env ?? process.env
  const uid = o.uid === undefined ? currentUid() : o.uid
  const gjs = o.gjsBin ?? 'gjs'
  const helper = o.helper ?? HELPER_PATH
  const names: Record<string, string> = { darwin: 'macOS', win32: 'Windows' }
  if (platform !== 'linux') return { ok: false, reason: `Video recording is built only for GNOME on Linux, and this is ${names[platform] ?? platform}.` }
  const session = (env.XDG_SESSION_TYPE ?? '').toLowerCase()
  if (session && session !== 'wayland') {
    return { ok: false, reason: `This is a ${session === 'x11' ? 'X11' : session} session, and video recording is built only for GNOME on Wayland.` }
  }
  const desktop = env.XDG_CURRENT_DESKTOP ?? ''
  if (desktop && !desktop.split(':').some((d) => d.toUpperCase() === 'GNOME')) {
    return { ok: false, reason: `The desktop is ${desktop}, and video recording is built only for GNOME Shell.` }
  }
  const res = await run(gjs, ['-m', helper, '--check', ...sessionArgs(env, uid)], { timeoutMs: 15_000 })
  if (res.code === 127) return { ok: false, reason: `gjs (${gjs}), which GNOME Shell's own recorder runs on, was not found.` }
  const check = lastEvent(res.stdout, 'check')
  if (!check) return { ok: false, reason: `The video recording check failed: ${stderrTail(res.stderr) || `exit code ${res.code}`}.` }
  const win = (check.window ?? {}) as Check
  const scr = (check.screen ?? {}) as Check
  const why = (c: Check) => String(c.reason ?? 'unknown reason').replace(/\.$/, '')
  if (win.supported === true) {
    return { ok: true, backend: 'gnome-window', fallback: scr.supported === true ? 'gnome-screen' : null, reason: `Mutter can record the focused window (${win.encoder ?? 'GStreamer'}).`, gjs, helper }
  }
  if (scr.supported === true) {
    return { ok: true, backend: 'gnome-screen', fallback: null, reason: `Recording the whole screen, because the window recorder is unavailable: ${why(win)}.`, gjs, helper }
  }
  return { ok: false, reason: `Neither GNOME recorder is available: ${why(win)}; ${why(scr)}.` }
}

type HelperEvent = { event: string; [k: string]: unknown }

function events(text: string): HelperEvent[] {
  const out: HelperEvent[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    try {
      const v = JSON.parse(line) as unknown
      if (v && typeof v === 'object' && typeof (v as HelperEvent).event === 'string') out.push(v as HelperEvent)
    } catch {
      // gjs warnings and partial lines are not events
    }
  }
  return out
}

function lastEvent(text: string, name: string): HelperEvent | null {
  return events(text).filter((e) => e.event === name).at(-1) ?? null
}

// ------------------------------------------------------------------ capture backends

export type ScreencastHandle = {
  backend: BackendId
  pid: number
  /** The recording, at its real path. */
  file: string
  /** ms since epoch of video time 0. */
  startedAt: number
  /** The helper's JSON-lines log. */
  log: string
  /** The focus check's hit, when `confirm` was given. */
  located?: LocateHit
}

export type StopResult = { file: string; ok: boolean; reason: string; bytes: number; cpuMs: number | null }

export type StartOptions = {
  backend: BackendId
  /** Absolute path; GNOME's container extension is added (a given .mp4/.mkv/.webm is dropped). */
  file: string
  fps?: number
  maxSeconds?: number
  watchDir?: string
  log?: string
  timeoutMs?: number
  confirm?: {
    run: Run
    /** Takes a fresh `orca screenshot`: its file and the ms just before the call. */
    still: () => Promise<{ file: string; at: number } | null>
    scale?: number
    /** Default 1000. */
    delayMs?: number
  }
}

export type ScreencastDeps = {
  /** Starts a process detached with stdout and stderr written to `log` (truncated first); answers its pid. */
  spawn?: (cmd: string, args: string[], log: string, env: Record<string, string>) => number
  /** The environment the helper is built from (default `process.env`) and the user id. */
  env?: Env
  uid?: number | null
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  isAlive?: (pid: number) => boolean
  kill?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void
  readText?: (file: string) => Promise<string>
  fileSize?: (file: string) => Promise<number | null>
  remove?: (file: string) => Promise<void>
  /** The focus check's matcher; default `locate`. */
  locate?: typeof locate
  gjsBin?: string
  helper?: string
}

/** One way to get a recording: start it, stop it, end with a finalized file. */
export interface CaptureBackend {
  readonly id: BackendId
  start(o: StartOptions, d?: ScreencastDeps): Promise<ScreencastHandle>
  stop(h: ScreencastHandle, d?: ScreencastDeps & { timeoutMs?: number }): Promise<StopResult>
}

function defaultSpawn(cmd: string, args: string[], log: string, env: Record<string, string>): number {
  // Truncate: a log left by an earlier run must not be read as this run's answer.
  const fd = openSync(log, 'w')
  try {
    const child = nodeSpawn(cmd, args, { detached: true, stdio: ['ignore', fd, fd], env })
    child.on('error', () => {})
    child.unref()
    if (child.pid === undefined) throw new ScreencastError('start_failed', `could not start ${cmd}`)
    return child.pid
  } finally {
    closeSync(fd)
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function deps(d: ScreencastDeps = {}) {
  return {
    spawn: d.spawn ?? defaultSpawn,
    now: d.now ?? Date.now,
    sleep: d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    isAlive: d.isAlive ?? defaultIsAlive,
    kill: d.kill ?? ((pid: number, sig: 'SIGTERM' | 'SIGKILL') => { try { process.kill(pid, sig) } catch { /* gone */ } }),
    readText: d.readText ?? ((f: string) => readFile(f, 'utf8').catch(() => '')),
    fileSize: d.fileSize ?? ((f: string) => stat(f).then((s) => s.size, () => null)),
    remove: d.remove ?? ((f: string) => rm(f, { force: true })),
    locate: d.locate ?? locate,
    env: d.env ?? process.env,
    uid: d.uid === undefined ? currentUid() : d.uid,
    gjsBin: d.gjsBin ?? 'gjs',
    helper: d.helper ?? HELPER_PATH,
  }
}

export function helperArgs(helper: string, o: { backend: BackendId; file: string; fps: number; maxSeconds: number; watchDir: string; env?: Env; uid?: number | null }): string[] {
  return [
    '-m', helper, '--backend', o.backend === 'gnome-window' ? 'window' : 'screen',
    '--file', o.file, '--fps', String(o.fps), '--max-seconds', String(o.maxSeconds), '--watch', o.watchDir,
    ...(o.env ? sessionArgs(o.env, o.uid ?? null) : []),
  ]
}

function tail(text: string): string {
  return stderrTail(text) || 'no output'
}

/** Both GNOME backends: the gjs helper, which speaks JSON lines in its log. */
export function gnomeBackend(id: BackendId): CaptureBackend {
  return {
    id,
    async start(o, d) {
      const x = deps(d)
      if (!path.isAbsolute(o.file)) throw new ScreencastError('invalid', `file must be an absolute path: ${o.file}`)
      const file = o.file.replace(/\.(mp4|webm|mkv)$/i, '')
      const fps = Math.max(1, Math.min(60, Math.round(o.fps ?? 30)))
      const maxSeconds = Math.max(1, o.maxSeconds ?? 120)
      const log = o.log ?? `${file}.log`
      const timeoutMs = o.timeoutMs ?? 15_000
      const args = helperArgs(x.helper, { backend: id, file, fps, maxSeconds, watchDir: o.watchDir ?? path.dirname(file), env: x.env, uid: x.uid })
      const pid = x.spawn(x.gjsBin, args, log, helperEnv(x.env, x.uid))
      const deadline = x.now() + timeoutMs
      for (;;) {
        const text = await x.readText(log)
        const started = lastEvent(text, 'started')
        if (started) return { backend: id, pid, file: String(started.file), startedAt: Number(started.at), log }
        const failed = lastEvent(text, 'error')
        if (failed?.code === 'locked') throw new ScreencastError('locked', String(failed.message))
        if (failed) throw new ScreencastError('start_failed', `video recording did not start: ${String(failed.message)}`)
        if (!x.isAlive(pid)) throw new ScreencastError('start_failed', `the recording helper exited before it started: ${tail(text)}`)
        if (x.now() >= deadline) {
          x.kill(pid, 'SIGTERM')
          throw new ScreencastError('start_timeout', `video recording did not start within ${timeoutMs} ms${text.trim() ? `: ${tail(text)}` : ''}`)
        }
        await x.sleep(50)
      }
    },
    async stop(h, d) {
      const x = deps(d)
      let killed = false
      if (x.isAlive(h.pid)) {
        x.kill(h.pid, 'SIGTERM')
        const deadline = x.now() + (d?.timeoutMs ?? 30_000)
        while (x.isAlive(h.pid)) {
          if (x.now() >= deadline) {
            // GNOME ends the recording itself when the helper's D-Bus connection closes.
            x.kill(h.pid, 'SIGKILL')
            killed = true
            break
          }
          await x.sleep(50)
        }
      }
      const stopped = lastEvent(await x.readText(h.log), 'stopped')
      const file = stopped ? String(stopped.file) : h.file
      const bytes = (await x.fileSize(file)) ?? 0
      if (bytes === 0) throw new ScreencastError('no_file', `the recording ${file} is missing or empty${stopped?.message ? `: ${String(stopped.message)}` : ''}`)
      const reason = killed || !stopped ? 'killed' : String(stopped.reason)
      const cpuMs = typeof stopped?.cpuMs === 'number' ? stopped.cpuMs : null
      return { file, ok: !killed && stopped?.ok === true, reason, bytes, cpuMs }
    },
  }
}

const BACKENDS: Record<BackendId, CaptureBackend> = { 'gnome-window': gnomeBackend('gnome-window'), 'gnome-screen': gnomeBackend('gnome-screen') }

export async function startScreencast(o: StartOptions, d?: ScreencastDeps): Promise<ScreencastHandle> {
  const backend = BACKENDS[o.backend]
  if (!backend) throw new ScreencastError('invalid', `unknown capture backend ${String(o.backend)}`)
  const h = await backend.start(o, d)
  if (!o.confirm) return h
  const x = deps(d)
  const discard = async (why: string): Promise<never> => {
    await backend.stop(h, d).catch(() => null)
    await x.remove(h.file).catch(() => {})
    await x.remove(h.log).catch(() => {})
    const what = o.backend === 'gnome-window' ? 'Orca was not the focused window' : 'the tab was not visible on screen'
    throw new ScreencastError('not_focused', `${what} when recording started, so the recording was stopped and deleted (${why})`)
  }
  await x.sleep(o.confirm.delayMs ?? 1000)
  const shot = await o.confirm.still().catch(() => null)
  if (!shot) return discard('no screenshot of the tab could be taken')
  const hit = await x.locate(o.confirm.run, { video: h.file, still: shot.file, atMs: Math.max(0, shot.at - h.startedAt), scale: o.confirm.scale })
  if (!hit.ok) return discard(hit.reason)
  return { ...h, located: hit }
}

export async function stopScreencast(h: ScreencastHandle, d?: ScreencastDeps & { timeoutMs?: number }): Promise<StopResult> {
  const backend = BACKENDS[h.backend]
  if (!backend) throw new ScreencastError('invalid', `unknown capture backend ${String(h.backend)}`)
  return backend.stop(h, d)
}

// ------------------------------------------------------------------ matching maths

/** An 8-bit greyscale picture, row-major. */
export type Gray = { width: number; height: number; data: Uint8Array }

/** Area-average resampling to `w` x `h`, separable, with fractional pixel coverage. */
export function resample(src: Gray, w: number, h: number): Gray {
  w = Math.max(1, Math.round(w))
  h = Math.max(1, Math.round(h))
  if (w === src.width && h === src.height) return src
  const tmp = new Float32Array(w * src.height)
  const wx = weights(src.width, w)
  for (let y = 0; y < src.height; y++) {
    const row = y * src.width
    for (let i = 0; i < w; i++) {
      const { start, ws } = wx[i]
      let s = 0
      for (let k = 0; k < ws.length; k++) s += src.data[row + start + k] * ws[k]
      tmp[y * w + i] = s
    }
  }
  const out = new Uint8Array(w * h)
  const wy = weights(src.height, h)
  for (let j = 0; j < h; j++) {
    const { start, ws } = wy[j]
    for (let i = 0; i < w; i++) {
      let s = 0
      for (let k = 0; k < ws.length; k++) s += tmp[(start + k) * w + i] * ws[k]
      out[j * w + i] = Math.max(0, Math.min(255, Math.round(s)))
    }
  }
  return { width: w, height: h, data: out }
}

function weights(n: number, m: number): { start: number; ws: number[] }[] {
  const step = n / m
  const out: { start: number; ws: number[] }[] = []
  for (let i = 0; i < m; i++) {
    let a = i * step
    let b = (i + 1) * step
    if (step < 1) {
      // Upscaling: bilinear-ish, one input pixel's width centred on the output pixel.
      const c = (i + 0.5) * step
      a = Math.max(0, c - 0.5)
      b = Math.min(n, c + 0.5)
    }
    const start = Math.floor(a)
    const end = Math.min(n, Math.ceil(b))
    const ws: number[] = []
    for (let k = start; k < end; k++) ws.push(Math.min(b, k + 1) - Math.max(a, k))
    const sum = ws.reduce((p, q) => p + q, 0) || 1
    out.push({ start, ws: ws.map((v) => v / sum) })
  }
  return out
}

/** Mean absolute difference of `t` placed at (x, y) in `f`, sampling every `step` pixels. */
export function meanAbsDiff(f: Gray, t: Gray, x: number, y: number, step = 1): number {
  let s = 0
  let n = 0
  for (let j = 0; j < t.height; j += step) {
    const fr = (y + j) * f.width + x
    const tr = j * t.width
    for (let i = 0; i < t.width; i += step) {
      s += Math.abs(f.data[fr + i] - t.data[tr + i])
      n++
    }
  }
  return n ? s / n : 255
}

function stdDev(g: Gray): number {
  let s = 0
  let s2 = 0
  for (const v of g.data) {
    s += v
    s2 += v * v
  }
  const n = g.data.length || 1
  return Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2))
}

/** Scales tried when the caller does not know the page's devicePixelRatio. */
export const COMMON_SCALES = [1, 1.25, 1.5, 2, 1.75, 1.125, 4 / 3, 2.5, 3]
/** Grey levels two pixels may differ by and still match, compared at half resolution. */
export const TOLERANCE = 24
/** A hit needs this score: both the share of all pixels and of structure pixels that match. */
export const MIN_SCORE = 0.85
/** Grey step between neighbours (at half resolution) that marks a structure pixel. */
export const EDGE_STEP = 24
/** A still needs at least this share of structure pixels to be placed. */
export const MIN_EDGE_SHARE = 0.0002
/** A second, separate place scoring within this of the best makes the match ambiguous. */
export const AMBIGUITY_MARGIN = 0.08
/** A still flatter than this (grey standard deviation) cannot be placed reliably. */
export const MIN_STDDEV = 4

export type Match =
  | { ok: true; x: number; y: number; width: number; height: number; score: number; scale: number }
  | { ok: false; reason: string; score: number }

type Candidate = { scale: number; x: number; y: number; w: number; h: number; mad: number }

/**
 * Finds `still` in `frame`: for each scale, a coarse search over every position on a
 * downsample (template about 32 px on its short side), the best few separate peaks refined
 * through a pyramid down to full resolution, then scored at half resolution as the share of
 * pixels that match. Misses when the best score is below `minScore`, when the still is too
 * flat to place, or when a second place elsewhere scores nearly as well.
 */
export function matchStill(frame: Gray, still: Gray, o: { scales?: number[]; minScore?: number } = {}): Match {
  const scales = o.scales?.length ? o.scales : COMMON_SCALES
  const minScore = o.minScore ?? MIN_SCORE
  if (stdDev(resample(still, still.width / 2, still.height / 2)) < MIN_STDDEV) return { ok: false, reason: 'the still is too plain to place on screen', score: 0 }
  const pyramid = new Map<number, Gray>()
  const frameAt = (level: number) => {
    let g = pyramid.get(level)
    if (!g) {
      g = resample(frame, frame.width / level, frame.height / level)
      pyramid.set(level, g)
    }
    return g
  }
  let best: (Match & { ok: true }) | null = null
  let bestMiss: Match & { ok: false } = { ok: false, reason: 'the still was not found on screen', score: 0 }
  for (const scale of scales) {
    const w = Math.round(still.width * scale)
    const h = Math.round(still.height * scale)
    if (w > frame.width || h > frame.height || w < 8 || h < 8) continue
    const coarse = Math.max(1, Math.min(w, h) / 32)
    const peaks = coarsePeaks(frameAt(coarse), resample(still, w / coarse, h / coarse), 4)
    const refined = peaks.map((p) => refine(frameAt, still, scale, w, h, p.x * coarse, p.y * coarse, coarse))
    const scored = refined.map((c) => ({ c, score: scoreAt(frameAt, still, c) })).sort((a, b) => b.score - a.score)
    if (!scored.length) continue
    const top = scored[0]
    const far = Math.min(w, h) / 4
    const rival = scored.find((s) => Math.hypot(s.c.x - top.c.x, s.c.y - top.c.y) > far)
    if (top.score < minScore) {
      if (top.score > bestMiss.score) bestMiss = { ok: false, reason: 'the still was not found on screen', score: round3(top.score) }
      continue
    }
    if (rival && rival.score >= top.score - AMBIGUITY_MARGIN) {
      if (top.score > bestMiss.score) bestMiss = { ok: false, reason: 'the still matches more than one place on screen', score: round3(top.score) }
      continue
    }
    if (!best || top.score > best.score) best = { ok: true, x: top.c.x, y: top.c.y, width: w, height: h, score: round3(top.score), scale }
  }
  // An ambiguous scale vetoes a hit at another scale only when it scored at least as well.
  if (best && bestMiss.reason.includes('more than one') && bestMiss.score >= best.score) return bestMiss
  return best ?? bestMiss
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function coarsePeaks(f: Gray, t: Gray, k: number): { x: number; y: number; mad: number }[] {
  const nx = f.width - t.width + 1
  const ny = f.height - t.height + 1
  if (nx <= 0 || ny <= 0) return []
  const step = Math.max(1, Math.floor(Math.sqrt((t.width * t.height) / 1024)))
  const all: { x: number; y: number; mad: number }[] = []
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) all.push({ x, y, mad: meanAbsDiff(f, t, x, y, step) })
  all.sort((a, b) => a.mad - b.mad)
  const radius = Math.max(1, Math.min(t.width, t.height) / 4)
  const out: typeof all = []
  for (const p of all) {
    if (out.every((q) => Math.hypot(p.x - q.x, p.y - q.y) > radius)) out.push(p)
    if (out.length >= k) break
  }
  return out
}

/** Pyramid refinement from a coarse level to full resolution by mean absolute difference. */
function refine(frameAt: (l: number) => Gray, still: Gray, scale: number, w: number, h: number, x0: number, y0: number, from: number): Candidate {
  let x = x0
  let y = y0
  let level = from
  let mad = 255
  while (true) {
    const next = level <= 1 ? 0 : Math.max(1, level / 3)
    if (next === 0) break
    const f = frameAt(next)
    const t = resample(still, w / next, h / next)
    const cx = Math.round(x / next)
    const cy = Math.round(y / next)
    const r = Math.ceil(level / next) + 1
    const step = Math.max(1, Math.floor(Math.sqrt((t.width * t.height) / 20_000)))
    let bx = cx
    let by = cy
    mad = Infinity
    for (let yy = cy - r; yy <= cy + r; yy++) {
      for (let xx = cx - r; xx <= cx + r; xx++) {
        if (xx < 0 || yy < 0 || xx + t.width > f.width || yy + t.height > f.height) continue
        const m = meanAbsDiff(f, t, xx, yy, step)
        if (m < mad) {
          mad = m
          bx = xx
          by = yy
        }
      }
    }
    x = bx * next
    y = by * next
    level = next
  }
  x = Math.max(0, Math.min(frameAt(1).width - w, Math.round(x)))
  y = Math.max(0, Math.min(frameAt(1).height - h, Math.round(y)))
  return { scale, x, y, w, h, mad }
}

/**
 * The match score at half resolution (which forgives resampling and text hinting): the lower
 * of two shares. `share` counts every template pixel within TOLERANCE of the frame; `edges`
 * counts only the template's structure (pixels next to a grey step above EDGE_STEP). A plain
 * background matches a plain region of another window, so `share` alone would accept a dark
 * page on a dark editor; `edges` demands the text, borders and shapes line up too.
 */
export function scorePlacement(f: Gray, t: Gray, x: number, y: number): { share: number; edges: number; score: number } {
  if (x < 0 || y < 0 || x + t.width > f.width || y + t.height > f.height) return { share: 0, edges: 0, score: 0 }
  let hit = 0
  let n = 0
  let eHit = 0
  let eN = 0
  for (let j = 0; j < t.height - 1; j++) {
    const fr = (y + j) * f.width + x
    const tr = j * t.width
    for (let i = 0; i < t.width - 1; i++) {
      const tv = t.data[tr + i]
      const ok = Math.abs(f.data[fr + i] - tv) <= TOLERANCE
      n++
      if (ok) hit++
      if (Math.abs(t.data[tr + i + 1] - tv) + Math.abs(t.data[tr + t.width + i] - tv) > EDGE_STEP) {
        eN++
        if (ok) eHit++
      }
    }
  }
  const share = n ? hit / n : 0
  // Too little structure to place: treat as no evidence.
  const edges = eN >= Math.max(40, n * MIN_EDGE_SHARE) ? eHit / eN : 0
  return { share, edges, score: Math.min(share, edges) }
}

function scoreAt(frameAt: (l: number) => Gray, still: Gray, c: Candidate): number {
  // Halve the frame's own rectangle, not the whole frame, so both halves share one pixel grid.
  const f = frameAt(1)
  if (c.x < 0 || c.y < 0 || c.x + c.w > f.width || c.y + c.h > f.height) return 0
  const region = new Uint8Array(c.w * c.h)
  for (let j = 0; j < c.h; j++) region.set(f.data.subarray((c.y + j) * f.width + c.x, (c.y + j) * f.width + c.x + c.w), j * c.w)
  const half = resample({ width: c.w, height: c.h, data: region }, c.w / 2, c.h / 2)
  return scorePlacement(half, resample(still, c.w / 2, c.h / 2), 0, 0).score
}

/** Score of `still` near a known rectangle (±`radius` px), for the second-moment check. */
export function verifyAt(frame: Gray, still: Gray, rect: { x: number; y: number; width: number; height: number }, radius = 3): number {
  const t1 = resample(still, rect.width, rect.height)
  let bx = rect.x
  let by = rect.y
  let mad = Infinity
  for (let y = rect.y - radius; y <= rect.y + radius; y++) {
    for (let x = rect.x - radius; x <= rect.x + radius; x++) {
      if (x < 0 || y < 0 || x + t1.width > frame.width || y + t1.height > frame.height) continue
      const m = meanAbsDiff(frame, t1, x, y, 2)
      if (m < mad) {
        mad = m
        bx = x
        by = y
      }
    }
  }
  if (mad === Infinity) return 0
  return scoreAt(() => frame, still, { scale: 1, x: bx, y: by, w: rect.width, h: rect.height, mad })
}

// ------------------------------------------------------------------ locate

type Tools = { ffmpegBin?: string; ffprobeBin?: string }

export type MediaProbe = { width: number; height: number; durationMs: number; frames: number | null; fps: number | null }

export function probeArgs(file: string, countFrames = false): string[] {
  return [
    '-v', 'error', ...(countFrames ? ['-count_frames'] : []), '-select_streams', 'v:0',
    '-show_entries', `stream=width,height,avg_frame_rate,nb_frames${countFrames ? ',nb_read_frames' : ''}:format=duration`,
    '-of', 'json', file,
  ]
}

export async function probe(run: Run, file: string, o: Tools & { countFrames?: boolean } = {}): Promise<MediaProbe | null> {
  const res = await run(o.ffprobeBin ?? 'ffprobe', probeArgs(file, o.countFrames), { timeoutMs: 60_000 })
  if (res.code !== 0) return null
  try {
    const j = JSON.parse(res.stdout) as { streams?: Record<string, string | number>[]; format?: { duration?: string } }
    const s = j.streams?.[0]
    if (!s) return null
    const [num, den] = String(s.avg_frame_rate ?? '0/0').split('/').map(Number)
    const frames = Number(s.nb_read_frames ?? s.nb_frames)
    return {
      width: Number(s.width),
      height: Number(s.height),
      durationMs: Math.round(Number(j.format?.duration ?? 0) * 1000) || 0,
      frames: Number.isFinite(frames) && frames > 0 ? frames : null,
      fps: den ? Math.round((num / den) * 100) / 100 : null,
    }
  } catch {
    return null
  }
}

/** One frame of `video` at `ms`, as raw 8-bit grey at full size. */
export function grayFrameArgs(video: string, ms: number, out: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-ss', (Math.max(0, ms) / 1000).toFixed(3), '-i', video, '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', out]
}

export function grayStillArgs(still: string, out: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', still, '-frames:v', '1', '-vf', 'format=gray', '-f', 'rawvideo', out]
}

async function readGray(run: Run, args: string[], out: string, width: number, height: number, ffmpeg: string, cwd: string): Promise<Gray | null> {
  const res = await run(ffmpeg, args, { cwd, timeoutMs: 60_000 })
  if (res.code !== 0) return null
  const data = await readFile(path.join(cwd, out)).catch(() => null)
  await rm(path.join(cwd, out), { force: true })
  if (!data || data.length < width * height) return null
  return { width, height, data: new Uint8Array(data.buffer, data.byteOffset, width * height) }
}

/** Video times tried after `atMs`, the moment before an `orca screenshot` (about 0.5 s long). */
export const TIME_OFFSETS = [250, 100, 400, 0, 550, -150]
/** How many of those moments get the search over every common scale. */
export const FULL_SEARCH_MOMENTS = 2

export type LocateHit = { ok: true; x: number; y: number; width: number; height: number; score: number; scale: number; atMs: number }
export type LocateResult = LocateHit | { ok: false; reason: string; score: number }

export async function locate(
  run: Run,
  o: Tools & {
    video: string
    still: string
    atMs: number
    scale?: number
    verify?: { still: string; atMs: number }
    minScore?: number
  }
): Promise<LocateResult> {
  const ffmpeg = o.ffmpegBin ?? 'ffmpeg'
  const video = path.resolve(o.video)
  const v = await probe(run, video, o)
  if (!v || !v.width || !v.height) return { ok: false, reason: `could not read the recording ${video}`, score: 0 }
  const s = await probe(run, path.resolve(o.still), o)
  if (!s || !s.width || !s.height) return { ok: false, reason: `could not read the still ${o.still}`, score: 0 }
  // Uncropped frames never leave this private folder beside the recording.
  const work = await mkdtemp(path.join(path.dirname(video), '.locate-'))
  try {
    const still = await readGray(run, grayStillArgs(path.resolve(o.still), 'still.gray'), 'still.gray', s.width, s.height, ffmpeg, work)
    if (!still) return { ok: false, reason: `could not decode the still ${o.still}`, score: 0 }
    const minScore = o.minScore ?? MIN_SCORE
    // A recording still being written reports no duration; frames past its end just miss.
    const clamp = (ms: number) => Math.max(0, v.durationMs > 0 ? Math.min(v.durationMs - 50, ms) : ms)
    let best = { ok: false, reason: 'the still was not found on screen', score: 0 } as LocateResult
    const frames = new Map<number, Gray | null>()
    const frameAt = async (at: number) => {
      if (!frames.has(at)) frames.set(at, await readGray(run, grayFrameArgs(video, at, 'frame.gray'), 'frame.gray', v.width, v.height, ffmpeg, work))
      return frames.get(at) ?? null
    }
    const consider = (m: Match, at: number) => {
      if (m.ok && (!best.ok || m.score > best.score)) best = { ...m, atMs: at }
      else if (!m.ok && !best.ok && m.score > best.score) best = m
    }
    // Pass 1, cheap: the hinted scale at every moment. Pass 2: every common scale, at the
    // first FULL_SEARCH_MOMENTS moments only (a full search costs about 1 s a frame).
    const moments = [...new Set(TIME_OFFSETS.map((off) => clamp(o.atMs + off)))]
    if (o.scale) {
      for (const at of moments) {
        const frame = await frameAt(at)
        if (frame) consider(matchStill(frame, still, { scales: [o.scale], minScore }), at)
        if (best.ok && best.score >= 0.95) break
      }
    }
    if (!best.ok) {
      for (const at of moments.slice(0, FULL_SEARCH_MOMENTS)) {
        const frame = await frameAt(at)
        if (frame) consider(matchStill(frame, still, { minScore }), at)
        if (best.ok && best.score >= 0.95) break
      }
    }
    frames.clear()
    if (!best.ok || !o.verify) return best
    const s2 = await probe(run, path.resolve(o.verify.still), o)
    if (!s2 || Math.round(s2.width * best.scale) !== best.width || Math.round(s2.height * best.scale) !== best.height) {
      return { ok: false, reason: 'the second still has a different size, so the tab moved or resized', score: best.score }
    }
    const still2 = await readGray(run, grayStillArgs(path.resolve(o.verify.still), 'still2.gray'), 'still2.gray', s2.width, s2.height, ffmpeg, work)
    if (!still2) return { ok: false, reason: `could not decode the still ${o.verify.still}`, score: best.score }
    let verified = 0
    for (const off of TIME_OFFSETS) {
      const frame = await readGray(run, grayFrameArgs(video, clamp(o.verify.atMs + off), 'frame.gray'), 'frame.gray', v.width, v.height, ffmpeg, work)
      if (frame) verified = Math.max(verified, verifyAt(frame, still2, best))
      if (verified >= minScore) break
    }
    if (verified < minScore) return { ok: false, reason: 'the second still did not match the same place, so the tab moved or was covered', score: round3(verified) }
    return { ...best, score: round3(Math.min(best.score, verified)) }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// ------------------------------------------------------------------ render

export type Crop = { x: number; y: number; width: number; height: number }
export type Caption = { atMs: number; text: string }
export type MediaInfo = { path: string; bytes: number; width: number; height: number; durationMs: number; frames: number | null; fps: number }

const PALETTEUSE = 'paletteuse=dither=sierra2_4a:diff_mode=rectangle'

const even = (n: number) => Math.max(2, 2 * Math.round(n / 2))

/** Output picture size: the crop scaled down to `maxWidth`, both sides even (yuv420p). */
export function renderSize(crop: Crop, maxWidth: number): { width: number; height: number } {
  const w = Math.min(crop.width, maxWidth)
  return { width: even(w), height: even((crop.height * w) / crop.width) }
}

/** Caption segments in output time (seconds): each from its time until the next. */
export function captionSegments(captions: Caption[], fromMs: number, toMs: number): { start: number; end: number; text: string; atMs: number }[] {
  const sorted = [...captions].filter((c) => c.text.trim()).sort((a, b) => a.atMs - b.atMs)
  const out: { start: number; end: number; text: string; atMs: number }[] = []
  sorted.forEach((c, i) => {
    const start = Math.max(c.atMs, fromMs)
    const end = Math.min(sorted[i + 1]?.atMs ?? toMs, toMs)
    if (end > start) out.push({ start: (start - fromMs) / 1000, end: (end - fromMs) / 1000, text: c.text, atMs: c.atMs })
  })
  return out
}

/**
 * The MP4 filter graph. The crop comes first, so nothing outside it is ever encoded. Caption
 * text is read from files in the cwd (`cap-<i>.txt`, `clock-<i>.txt`), never interpolated.
 */
export function mp4Filter(o: { crop: Crop; fps: number; size: { width: number; height: number }; segments: { start: number; end: number }[]; clock: boolean }): string {
  const { crop, size } = o
  const parts = [
    `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
    `fps=${o.fps}`,
    `scale=${size.width}:${size.height}:flags=lanczos`,
    'setsar=1',
  ]
  if (o.segments.length) {
    const { fontSize, bar, pad } = captionLayout(size.width)
    const barEven = even(bar)
    const y = `h-${barEven}+(${barEven}-lh)/2`
    const common = `fontsize=${fontSize}:expansion=none:y_align=font:y=${y}`
    parts.push(`pad=iw:ih+${barEven}:0:0:color=${BAR_COLOR}`)
    o.segments.forEach((s, i) => {
      const on = `enable='between(t,${s.start.toFixed(3)},${(s.end - 0.001).toFixed(3)})'`
      parts.push(`drawtext=textfile=cap-${i}.txt:${common}:fontcolor=${TEXT_COLOR}:x=${pad}:${on}`)
      if (o.clock) parts.push(`drawtext=textfile=clock-${i}.txt:${common}:fontcolor=${MUTED_COLOR}:x=w-tw-${pad}:${on}`)
    })
  }
  parts.push('format=yuv420p')
  return parts.join(',')
}

export function mp4Args(o: { video: string; fromMs: number; toMs: number; filter: string; encoder: string; output: string }): string[] {
  const quality = o.encoder === 'libx264' ? ['-preset', 'veryfast', '-crf', '23'] : ['-b:v', '4M']
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', (o.fromMs / 1000).toFixed(3), '-t', ((o.toMs - o.fromMs) / 1000).toFixed(3), '-i', o.video,
    '-vf', o.filter, '-an', '-c:v', o.encoder, ...quality, '-movflags', '+faststart', o.output,
  ]
}

export function gifArgs(o: { input: string; fps: number; output: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', o.input,
    '-filter_complex', `[0:v]fps=${o.fps},split[a][b];[a]palettegen=stats_mode=full:max_colors=256[p];[b][p]${PALETTEUSE}`,
    '-loop', '0', '-f', 'gif', o.output,
  ]
}

/** The first H.264 encoder this ffmpeg has, or null. */
export async function h264Encoder(run: Run, ffmpeg = 'ffmpeg'): Promise<string | null> {
  const res = await run(ffmpeg, ['-hide_banner', '-encoders'], { timeoutMs: 20_000 })
  if (res.code !== 0) return null
  for (const name of ['libx264', 'libopenh264']) if (new RegExp(`\\s${name}\\s`).test(res.stdout)) return name
  return null
}

export async function renderScreencast(
  run: Run,
  o: Tools & {
    video: string
    crop: Crop
    /** Video time, ms. Defaults: the whole recording. */
    fromMs?: number
    toMs?: number
    captions?: Caption[]
    /** Wall-clock ms of video time 0 (the handle's `startedAt`), for the clock in the bar. */
    clockStart?: number
    /** Default 960. */
    maxWidth?: number
    /** MP4 frame rate, default 30; GIF frame rate, default 15. */
    fps?: number
    gifFps?: number
    /** Output path without extension: writes `<out>.mp4` and `<out>.gif`. */
    out: string
  }
): Promise<{ mp4: MediaInfo; gif: MediaInfo; warnings: string[] }> {
  const ffmpeg = o.ffmpegBin ?? 'ffmpeg'
  const video = path.resolve(o.video)
  const v = await probe(run, video, o)
  if (!v) throw new ScreencastError('invalid', `could not read the recording ${video}`)
  const c = o.crop
  const ints = [c.x, c.y, c.width, c.height].every((n) => Number.isInteger(n))
  if (!ints || c.x < 0 || c.y < 0 || c.width < 2 || c.height < 2 || c.x + c.width > v.width || c.y + c.height > v.height) {
    throw new ScreencastError('invalid', `crop ${c.width}x${c.height}+${c.x}+${c.y} is not inside the ${v.width}x${v.height} recording`)
  }
  const fromMs = Math.max(0, o.fromMs ?? 0)
  const toMs = Math.min(v.durationMs, o.toMs ?? v.durationMs)
  if (!(toMs > fromMs)) throw new ScreencastError('invalid', `nothing to cut between ${fromMs} and ${toMs} ms`)
  const fps = Math.max(1, Math.min(60, Math.round(o.fps ?? 30)))
  const gifFps = Math.max(1, Math.min(50, Math.round(o.gifFps ?? 15)))
  const size = renderSize(c, o.maxWidth ?? 960)
  const encoder = await h264Encoder(run, ffmpeg)
  if (!encoder) throw new ScreencastError('encode_failed', 'this ffmpeg has no H.264 encoder (libx264 or libopenh264)')
  const out = path.resolve(o.out.replace(/\.(mp4|gif)$/i, ''))
  const mp4 = `${out}.mp4`
  const gif = `${out}.gif`
  const warnings: string[] = []
  const work = await mkdtemp(path.join(path.dirname(out), '.render-'))
  try {
    const segments = captionSegments(o.captions ?? [], fromMs, toMs)
    for (const [i, s] of segments.entries()) {
      await writeFile(path.join(work, `cap-${i}.txt`), captionLeftText(null, s.text, size.width))
      if (o.clockStart !== undefined) await writeFile(path.join(work, `clock-${i}.txt`), clockText(o.clockStart + s.atMs))
    }
    const encode = (segs: typeof segments) =>
      run(ffmpeg, mp4Args({ video, fromMs, toMs, encoder, output: mp4, filter: mp4Filter({ crop: c, fps, size, segments: segs, clock: o.clockStart !== undefined }) }), { cwd: work, timeoutMs: 600_000 })
    let res = await encode(segments)
    if (res.code !== 0 && segments.length && /drawtext/.test(res.stderr)) {
      warnings.push('This ffmpeg has no drawtext filter, so the video has no captions.')
      res = await encode([])
    }
    if (res.code !== 0) throw new ScreencastError('encode_failed', `ffmpeg could not write the MP4: ${stderrTail(res.stderr) || `exit code ${res.code}`}`)
    const g = await run(ffmpeg, gifArgs({ input: mp4, fps: gifFps, output: gif }), { cwd: work, timeoutMs: 600_000 })
    if (g.code !== 0) throw new ScreencastError('encode_failed', `ffmpeg could not write the GIF: ${stderrTail(g.stderr) || `exit code ${g.code}`}`)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  const info = async (file: string, rate: number): Promise<MediaInfo> => {
    const p = await probe(run, file, { ...o, countFrames: true })
    if (!p) throw new ScreencastError('encode_failed', `ffmpeg wrote ${file}, but it cannot be read back`)
    const bytes = (await stat(file).catch(() => null))?.size ?? 0
    return { path: file, bytes, width: p.width, height: p.height, durationMs: p.durationMs, frames: p.frames, fps: rate }
  }
  const mp4Info = await info(mp4, fps)
  const gifInfo = await info(gif, gifFps)
  if (gifInfo.bytes > 10 * 1024 * 1024) warnings.push(`The GIF is ${(gifInfo.bytes / 1048576).toFixed(1)} MB, over GitHub's 10 MB image limit.`)
  return { mp4: mp4Info, gif: gifInfo, warnings }
}
