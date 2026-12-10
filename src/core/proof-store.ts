// The proof store: recording sessions, frames and finished GIF proofs of one worktree.
// Persistent state lives in the resolved proof directory; every method re-reads it so
// the CLI and worker agree. `run` is the one seam (real or fake).

import { type Annotation, parseAnnotations } from './annotations.ts'
import { prepareDrawtextFont, renderAnnotations } from './annotation-render.ts'
import { captureAnnotatedBrowser } from './annotation-browser.ts'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  CaptureSource,
  FinishOptions,
  Frame,
  Preflight,
  Proof,
  ProofErrorCode,
  ProofStore,
  ProofStoreOptions,
  ProofVideo,
  PointerEvent,
  Recorder,
  RecorderStopCode,
  AutoSnapResult,
  Run,
  RunResult,
  Session,
  SnapOptions,
  SnapResult,
  StartOptions,
  ScreencastFns,
  VideoRecording,
} from './types.ts'
import {
  BAR_COLOR,
  captionLayout,
  captionLeftText,
  TEXT_COLOR,
  clockText,
  drawtextHint,
  finalDelayCs,
  frameName,
  gifArgs,
  installHint,
  ffmpegProblem,
  outputSize,
  paletteArgs,
  pngSize,
  prepareArgs,
  preparedName,
  realGifArgs,
  realPaletteArgs,
  realScript,
  SIG_HEIGHT,
  SIG_WIDTH,
  signatureArgs,
  stderrTail,
  visiblyChanged,
} from './ffmpeg.ts'
import { captureBrowser, captureFile, captureWindow, type CaptureEnv, type CaptureOutcome } from './capture.ts'
import {
  concatList,
  cursorPlan,
  DEFAULT_MAX_HOLD_MS,
  entries,
  frameDurations,
  frameStarts,
  motionIntervals,
  overlayScript,
  stickyLabels,
  eventGifTime,
} from './timeline.ts'
import { cursorHeight, cursorSprite, ringSprites } from './sprites.ts'
import { parsePointerReply, pointerEvalArgs, thinPointer } from './pointer.ts'
import { detectScreencast, locate, renderScreencast, startScreencast, stopScreencast, type MediaInfo, type ScreencastHandle } from './screencast.ts'
import { cutRange, locateMoments, sentence, videoCaptions } from './video.ts'
import { findChrome } from './cdp.ts'
import { checkOrcaTab, closeOrcaTab, namedProfileDir, openOrcaTab, ProfileRefused, removeTempProfile } from './browser-profile.ts'
import { defaultOrcaBin } from './runtime.ts'
import { resolveProofDir } from './storage.ts'
import {
  act as smoothAct,
  type ActVerb,
  boxFilters,
  type Hold,
  readSmoothLogs,
  SMOOTH_FPS,
  SMOOTH_VIEWPORT,
  smoothConcat,
  smoothFilter,
  smoothGifArgs,
  smoothPlan,
  smoothStill,
  smoothVerifyRedaction,
} from './smooth.ts'

/** GitHub refuses images above this size in Markdown, so `finish` warns past it. */
export const GIF_WARN_BYTES = 10 * 1024 * 1024
/** Recorder defaults. */
export const DEFAULT_INTERVAL_MS = 250
export const MIN_INTERVAL_MS = 100
export const DEFAULT_MAX_FRAMES = 600
export const DEFAULT_MAX_SECONDS = 600
export const DEFAULT_MAX_WIDTH = 960

/**
 * What the recorder process needs beyond the public store: drain the page's pointer events
 * into the session. Not part of `ProofStore` because only the recorder calls it.
 */
export type RecorderStore = ProofStore & {
  /** One `orca eval` that drains pointer events into session.json; never throws. Answers how many were stored. */
  pollPointer(sessionId: string): Promise<number>
  /** Stops the session's screen recording, keeping the file; for a recorder that stopped by itself. Never throws. */
  stopVideo(sessionId: string): Promise<void>
  /** Smooth sessions: the recorder reports the browser it launched. */
  smoothReady(sessionId: string, info: { port: number; pid: number; profileDir?: string }): Promise<void>
  /** Smooth sessions: one visible action in the recording browser. */
  act(verb: ActVerb, args: string[]): Promise<{ verb: ActVerb; ms: number; url: string }>
}

export class ProofError extends Error {
  code: ProofErrorCode
  hint?: string
  constructor(code: ProofErrorCode, message: string, hint?: string) {
    super(message)
    this.name = 'ProofError'
    this.code = code
    if (hint) this.hint = hint
  }
}

/** child_process adapter: never rejects; a missing command resolves with code 127. */
export const realRun: Run = (cmd, args, opts) =>
  new Promise<RunResult>((resolve) => {
    execFile(
      cmd,
      [...args],
      { cwd: opts?.cwd, timeout: opts?.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr })
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean }
        if (e.code === 'ENOENT') return resolve({ code: 127, stdout: '', stderr: `${cmd}: command not found` })
        if (e.killed) return resolve({ code: 124, stdout, stderr: `${stderr}\n${cmd}: timed out`.trim() })
        resolve({ code: typeof e.code === 'number' ? e.code : 1, stdout, stderr: stderr || e.message })
      }
    )
  })

export function proofMarkdown(proof: Proof): string {
  const alt = (proof.labels[0] ?? proof.id).replace(/[[\]\\]/g, '\\$&')
  const target = /[\s()<>]/.test(proof.embedPath) ? `<${proof.embedPath}>` : proof.embedPath
  return `![GIF proof: ${alt}](${target})`
}

/**
 * The worktree root proofs belong to. Without `worktree`: the git toplevel of `cwd`, or `cwd`
 * outside a repo. With a selector (`active`, `current`, `path:…`, `branch:…`): Orca's answer.
 */
export async function resolveRoot(opts: { cwd: string; worktree?: string; run?: Run; orcaBin?: string; gitBin?: string }): Promise<string> {
  const run = opts.run ?? realRun
  if (!opts.worktree) {
    const res = await run(opts.gitBin ?? 'git', ['rev-parse', '--show-toplevel'], { cwd: opts.cwd, timeoutMs: 10_000 })
    const top = res.stdout.trim()
    return res.code === 0 && top ? path.resolve(top) : path.resolve(opts.cwd)
  }
  const orcaBin = opts.orcaBin ?? defaultOrcaBin()
  const res = await run(orcaBin, ['worktree', 'show', '--worktree', opts.worktree, '--json'], { cwd: opts.cwd, timeoutMs: 15_000 })
  if (res.code === 127) {
    throw new ProofError('invalid', `--worktree needs the orca CLI, and ${orcaBin} was not found`, 'Run inside the worktree without --worktree, or set ORCA_CLI_COMMAND.')
  }
  let reply: { ok?: boolean; result?: { worktree?: { path?: unknown } }; error?: { message?: string } } | null = null
  try {
    reply = JSON.parse(res.stdout)
  } catch {}
  const p = reply?.result?.worktree?.path
  if (reply?.ok && typeof p === 'string' && p) return path.resolve(p)
  const why = reply?.error?.message ?? (stderrTail(res.stderr) || `exit code ${res.code}`)
  throw new ProofError('not_found', `No Orca worktree matches ${opts.worktree}: ${why}`, 'Selectors: active, current, path:<dir>, branch:<name>.')
}

// ---------------------------------------------------------------- file helpers

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n')
  try {
    await rename(tmp, file)
  } catch (err) {
    await rm(tmp, { force: true })
    throw err
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

/** A mkdir lock around read-modify-write of session.json; stale after 30 s. */
async function withLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lock = path.join(dir, '.lock')
  const deadline = Date.now() + 10_000
  for (;;) {
    try {
      await mkdir(lock)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age > 30_000) await rm(lock, { recursive: true, force: true })
      else if (Date.now() > deadline) throw new ProofError('invalid', `The session is locked by another command (${lock})`)
      else await new Promise((r) => setTimeout(r, 25))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
}

function stamp(at: number): string {
  const d = new Date(at)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** What a sidecar holds: the `Proof` fields that cannot be read from disk. */
type Sidecar = {
  version: 1
  id: string
  createdAt: number
  embedPath: string
  /** Copy made for an `out` with a folder part, relative to the root; null when none. */
  copy: string | null
  worktree: string
  branch: string | null
  frameCount: number
  fps: number
  durationMs: number
  width: number
  height: number
  labels: string[]
  sessionId: string
  /** The MP4 cut from the screen recording, when there is one. */
  video?: SidecarVideo | null
}

type SidecarVideo = {
  /** File name beside the GIF. */
  file: string
  /** Copy beside the GIF's copy, relative to the root; null when none. */
  copy: string | null
  fps: number
  durationMs: number
  width: number
  height: number
}

/** Screen recording frame rate. */
export const VIDEO_FPS = 30

const toPosix = (p: string) => p.split(path.sep).join('/')

// ---------------------------------------------------------------- recorder process

/** The CLI shim the default recorder runs. */
export const BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'gif-proof')

/** Spawns `gif-proof record` detached, so it outlives the CLI call and the Orca worker. */
export function defaultSpawnRecorder(session: Session, root: string, pluginKey?: string): number {
  const child = spawn(process.execPath, [BIN_PATH, 'record', '--session', session.id, '--root', root], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: pluginKey === undefined ? process.env : { ...process.env, ORCA_GIF_PROOF_PLUGIN_KEY: pluginKey },
  })
  child.unref()
  if (!child.pid) throw new Error('the recorder process did not start')
  return child.pid
}

// A shared project can be recorded by another checkout, an installed panel or the legacy shim.
async function isSessionRecorder(pid: number, sessionId: string, root: string): Promise<boolean> {
  if (process.platform !== 'linux') return true
  let cmdline: string
  try {
    cmdline = await readFile(`/proc/${pid}/cmdline`, 'utf8')
  } catch (err) {
    if (['ENOENT', 'ESRCH'].includes((err as NodeJS.ErrnoException).code ?? '')) return false
    throw new ProofError('invalid', `Cannot verify recording process ${pid}: ${(err as Error).message}`)
  }
  const [node, launcher, command, sessionFlag, id, rootFlag, worktree, ...extra] = cmdline.split('\0')
  const matchesRecorder = node && (node === process.execPath || ['node', 'nodejs'].includes(path.basename(node)))
    && launcher && path.isAbsolute(launcher) && path.basename(path.dirname(launcher)) === 'bin'
    && ['gif-proof', 'orca-gif-proof'].includes(path.basename(launcher))
    && command === 'record' && sessionFlag === '--session' && id === sessionId
    && rootFlag === '--root' && worktree && path.isAbsolute(worktree) && extra.length === 1 && extra[0] === ''
  if (!matchesRecorder) return false
  if (worktree === root) return true
  // The recorder and the stopping client can enter the same project through different symlinks.
  try {
    const [recorded, current] = await Promise.all([stat(worktree, { bigint: true }), stat(root, { bigint: true })])
    return recorded.dev === current.dev && recorded.ino === current.ino
  } catch (err) {
    if (['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return false
    throw new ProofError('invalid', `Cannot verify recording project: ${(err as Error).message}`)
  }
}

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** SIGTERM, wait up to `graceMs` for the process to exit, then SIGKILL. */
export async function defaultStopProcess(
  pid: number,
  isAlive: (pid: number) => boolean = defaultIsAlive,
  graceMs = 5000,
  stillOwned?: () => Promise<boolean>,
): Promise<void> {
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig)
    } catch {}
  }
  const waitGone = async (ms: number) => {
    const end = Date.now() + ms
    while (isAlive(pid) && Date.now() < end) await new Promise((r) => setTimeout(r, 50))
    return !isAlive(pid)
  }
  if (stillOwned && !(await stillOwned())) return
  signal('SIGTERM')
  if (await waitGone(graceMs)) return
  if (stillOwned && !(await stillOwned())) return
  signal('SIGKILL')
  await waitGone(1000)
}

/**
 * Whether `pid` is the screen recording helper: on Linux its command line must name
 * gnome-screencast.js; elsewhere (no /proc) a live pid is taken as the helper, as before.
 */
export async function defaultIsScreencastHelper(pid: number): Promise<boolean> {
  if (process.platform !== 'linux') return true
  const cmd = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => null)
  return cmd !== null && cmd.includes('gnome-screencast.js')
}

/** The recorder notes why it stopped on its own, for `status` and the panel. */
export async function markRecorderStopped(dir: string, sessionId: string, code: RecorderStopCode, reason: string, at: number): Promise<void> {
  const sdir = path.join(dir, sessionId)
  const file = path.join(sdir, 'session.json')
  if (!(await exists(sdir))) return
  await withLock(sdir, async () => {
    const s = await readJson<Session>(file)
    if (!s) return
    s.recorder = null
    s.recorderStopped = { code, reason, at }
    await writeJsonAtomic(file, s)
  })
}

// ---------------------------------------------------------------- the store

// A synchronous sample at the CLI response is visible to all stores in this process
// before their asynchronous scratch metadata writes finish. Null means no response yet.
const captureClocks = new Map<string, number | null>()

export function createProofStore(opts: ProofStoreOptions): RecorderStore {
  const root = path.resolve(opts.root)
  const dir = resolveProofDir(root, opts.recorderSessionId)
  const run = opts.run ?? realRun
  const now = opts.now ?? Date.now
  const ffmpegBin = opts.ffmpegBin ?? (process.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg')
  const orcaBin = opts.orcaBin ?? defaultOrcaBin()
  const gitBin = opts.gitBin ?? 'git'
  const pluginKey = opts.pluginKey
  const isAlive = opts.isAlive ?? defaultIsAlive
  const stopProcess = opts.stopProcess ?? ((pid: number, stillOwned?: () => Promise<boolean>) => defaultStopProcess(pid, isAlive, 5000, stillOwned))
  const isRecorderProcess = opts.isRecorderProcess ?? isSessionRecorder
  const isScreencastHelper = opts.isScreencastHelper ?? defaultIsScreencastHelper
  const spawnRecorder = opts.spawnRecorder ?? ((session: Session) => defaultSpawnRecorder(session, root, pluginKey))
  // ffprobe sits beside ffmpeg.
  const ffprobeBin = ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
  const sc: ScreencastFns = {
    detect: (r) => detectScreencast(r),
    start: (o) => startScreencast(o),
    stop: (h) => stopScreencast(h),
    locate,
    render: renderScreencast,
    ...opts.screencast,
  }
  const activeFile = path.join(dir, 'active.json')
  /** The Orca tab this call records (`orcaTab.pageId`), or null for the worktree's active tab. */
  let recordingPage: string | null = null
  const sessionDir = (id: string) => path.join(dir, id)

  /** Set from the session being captured: `--allow-default-profile` was passed at start. */
  let allowPersonal = false
  const profileScopes = new Map<string, string>()

  /**
   * Refuses to record an Orca tab that uses the person's own profile, or whose profile cannot
   * be checked; see browser-profile.ts. Runs before every browser capture. At `start`
   * (`lenient`), only a tab found to be personal is refused: a session of supplied images
   * needs no Orca, and every capture checks again.
   */
  async function guardOrcaTab(lenient = false): Promise<string | null | undefined> {
    if (opts.allowDefaultProfile || allowPersonal) return recordingPage ?? undefined
    try {
      const r = await checkOrcaTab(run, orcaBin, root, recordingPage, profileScopes)
      // No tab to check: null, and the caller records nothing, since a tab opened a moment
      // later would be unchecked.
      return r === 'none' ? null : r.page
    } catch (err) {
      if (err instanceof ProfileRefused) {
        if (lenient && err.unverified) return undefined
        throw new ProofError('invalid', err.message, err.hint)
      }
      throw err
    }
  }

  /** Closes the session's own Orca tab and deletes the profile gif-proof made. Never throws. */
  async function releaseOrcaTab(s: Session | null): Promise<void> {
    await closeOrcaTab(run, orcaBin, root, s?.orcaTab).catch(() => {})
  }
  const sessionFile = (id: string) => path.join(dir, id, 'session.json')

  async function ensureDir(): Promise<void> {
    await mkdir(dir, { recursive: true })
    const ignore = path.join(dir, '.gitignore')
    if (!(await exists(ignore))) await writeFile(ignore, '*\n')
  }

  async function activeId(): Promise<string | null> {
    const a = await readJson<{ sessionId?: unknown }>(activeFile)
    return a && typeof a.sessionId === 'string' && NAME_RE.test(a.sessionId) ? a.sessionId : null
  }

  /** session.json as stored: `recorder` is whatever was last written, alive or not. */
  async function readSession(id: string): Promise<Session | null> {
    const s = await readJson<Session>(sessionFile(id))
    if (!s || !Array.isArray(s.frames)) return null
    const frames = s.frames.map((f) => ({
      file: f.file, label: f.label ?? null, at: f.at, source: f.source, auto: f.auto === true,
      ...(f.timing === 'acquisition' && { timing: f.timing }),
      ...(f.videoRequestedAt !== undefined && { videoRequestedAt: f.videoRequestedAt }),
    }))
    return { ...s, frames, recorder: s.recorder ?? null, pointer: Array.isArray(s.pointer) ? s.pointer : [], video: s.video ?? null }
  }

  /** The stored session with `recorder` cleared unless its process is alive. */
  function live(s: Session): Session {
    const r = s.recorder
    return { ...s, recorder: r && r.pid > 0 && isAlive(r.pid) ? r : null }
  }

  async function active(): Promise<Session | null> {
    const id = await activeId()
    if (!id) return null
    const s = await readSession(id)
    return s ? live(s) : null
  }

  /** Changes session.json under the session lock; null when the session is gone. */
  async function updateSession(id: string, fn: (s: Session) => void): Promise<Session | null> {
    if (!(await exists(sessionDir(id)))) return null
    return withLock(sessionDir(id), async () => {
      const s = await readSession(id)
      if (!s) return null
      fn(s)
      await writeJsonAtomic(sessionFile(id), s)
      return s
    })
  }

  /** Every still capture owns a private scratch directory, outside its session folder.
   * Its owner PID lets another command remove abandoned captures without racing a
   * live explicit snap (including one that outlives the session). mkdtemp uses 0700.
   */
  async function captureScratch(): Promise<string> {
    return mkdtemp(path.join(dir, `.capture-${process.pid}-`))
  }

  async function entriesIfPresent(folder: string): Promise<string[]> {
    try {
      return await readdir(folder)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
  }

  async function scrubAbandonedCaptures(): Promise<void> {
    for (const name of await entriesIfPresent(dir)) {
      const owner = /^\.capture-(\d+)-[A-Za-z0-9]{6}$/.exec(name)
      if (!owner) continue
      const pid = Number(owner[1])
      if (pid > 0 && pid !== process.pid && !isAlive(pid)) {
        await rm(path.join(dir, name), { recursive: true, force: true })
      }
    }
  }

  /** Stops a session's recorder, when one runs, and waits for it to exit. */
  async function stopRecorder(id: string | null): Promise<void> {
    const s = id ? await readSession(id) : null
    const pid = s?.recorder?.pid
    try {
      if (id && pid && Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && isAlive(pid)) {
        const stillOwned = () => isRecorderProcess(pid, id, root)
        if (await stillOwned()) {
          await stopProcess(pid, stillOwned)
          if (s?.annotations?.some(a => a.kind === 'redact') && isAlive(pid) && await stillOwned()) {
            throw new ProofError('invalid', 'The redacted recorder did not stop; retry after it has exited')
          }
        }
      }
    } finally {
      await scrubAbandonedCaptures()
    }
    // The recorder closes its browser on the way out; after a hard kill it may be left over.
    const cp = s?.smooth?.chromePid
    if (cp && cp > 0 && cp !== process.pid && isAlive(cp) && (await isSmoothChrome(cp, s!.smooth?.profileDir || s!.id))) {
      try {
        process.kill(cp, 'SIGKILL')
      } catch {}
    }
    // The recorder deletes its temporary profile on the way out; after a hard kill, this does.
    if (s?.smooth && !s.smooth.profile) await removeTempProfile(s.smooth.profileDir)
  }

  /** Whether `pid` is this session's headless Chrome: its command line names the session's profile folder. */
  async function isSmoothChrome(pid: number, marker: string): Promise<boolean> {
    if (process.platform !== 'linux') return true
    const cmd = await readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
    return cmd.includes('--remote-debugging-port') && cmd.includes(marker)
  }

  /** The screen recording's handle, for `screencast.ts`. */
  function handle(v: VideoRecording): ScreencastHandle {
    return { backend: v.backend as ScreencastHandle['backend'], pid: v.pid, file: v.file, startedAt: v.startedAt, log: v.log }
  }

  /**
   * Stops a session's screen recording without keeping it (cancel, start --force): the
   * session folder, with the raw recording in it, is deleted next. Never throws.
   */
  async function killVideo(id: string | null): Promise<void> {
    if (!id) return
    const v = (await readSession(id))?.video
    if (v && (await helperRunning(v))) await stopProcess(v.pid).catch(() => {})
  }

  /**
   * Whether the session's recording helper still runs. The helper can stop by itself (max
   * seconds, stream closed) and its pid be reused later, so a pid that is alive is not enough:
   * the log must not say it stopped, and the process must be the helper.
   */
  async function helperRunning(v: VideoRecording): Promise<boolean> {
    if (!(v.pid > 0) || v.pid === process.pid || !isAlive(v.pid)) return false
    if (/"event"\s*:\s*"stopped"/.test(await readFile(v.log, 'utf8').catch(() => ''))) return false
    return isScreencastHelper(v.pid)
  }

  /**
   * Stops the helper, when it still runs, so it saves the recording; keeps the file. For the
   * recorder when it stops by itself, so the video ends with the stills. Never throws.
   */
  async function stopVideo(sessionId: string): Promise<void> {
    const v = (await readSession(sessionId))?.video
    if (v && (await helperRunning(v))) await sc.stop(handle(v)).catch(() => null)
  }

  async function dropActive(id: string | null): Promise<void> {
    if (id) await rm(sessionDir(id), { recursive: true, force: true })
    await rm(activeFile, { force: true })
  }

  async function branch(): Promise<string | null> {
    const res = await run(gitBin, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, timeoutMs: 10_000 })
    const b = res.stdout.trim()
    return res.code === 0 && b && b !== 'HEAD' ? b : null
  }

  function recorderSettings(o: StartOptions): Omit<Recorder, 'pid' | 'startedAt'> {
    const intervalMs = o.intervalMs ?? DEFAULT_INTERVAL_MS
    const source = o.source ?? 'auto'
    const maxFrames = o.maxFrames ?? DEFAULT_MAX_FRAMES
    const maxSeconds = o.maxSeconds ?? DEFAULT_MAX_SECONDS
    if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS) throw new ProofError('invalid', `The interval must be at least ${MIN_INTERVAL_MS} ms, got ${intervalMs}`)
    if (!['auto', 'browser', 'window'].includes(source)) throw new ProofError('invalid', `The recorder source must be auto, browser or window, got ${source}`)
    if (!Number.isInteger(maxFrames) || maxFrames < 1) throw new ProofError('invalid', `maxFrames must be a whole number above 0, got ${maxFrames}`)
    if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new ProofError('invalid', `maxSeconds must be above 0, got ${maxSeconds}`)
    return { intervalMs, source, maxFrames, maxSeconds }
  }

  async function start(o: StartOptions = {}): Promise<Session> {
    if (o.video && !o.auto) throw new ProofError('invalid', 'Video recording needs the automatic recorder, not a manual session')
    const smooth = o.smooth ?? null
    if (smooth) {
      if (!o.auto) throw new ProofError('invalid', 'Smooth recording needs the recorder, not a manual session')
      if (o.video) throw new ProofError('invalid', 'Smooth recording already records motion; leave out --video')
      if (o.source && o.source !== 'auto' && o.source !== 'browser') throw new ProofError('invalid', 'Smooth recording records its own browser; --source does not apply')
      if (!findChrome()) {
        throw new ProofError('invalid', 'Smooth recording needs Google Chrome or Chromium, and none was found', 'Install one, set ORCA_GIF_PROOF_CHROME to its path, or record the Orca tab in stills with `start --steps`.')
      }
      if (o.orcaProfile) throw new ProofError('invalid', 'Smooth recording runs its own browser; --orca-profile records an Orca tab with --steps')
    } else if (o.orcaProfile && o.source === 'window') {
      throw new ProofError('invalid', '--orca-profile records its own Orca tab; --source window records the whole window')
    }
    let profileDir: string | null = null
    if (smooth?.profile) {
      try {
        profileDir = namedProfileDir(smooth.profile, { allowDefault: o.allowDefaultProfile })
      } catch (err) {
        if (err instanceof ProfileRefused) throw new ProofError('invalid', err.message, err.hint)
        throw err
      }
    }
    // Orca stills record the worktree's active tab unless the session opens its own.
    if (!smooth && !o.orcaProfile && !o.allowDefaultProfile && o.source !== 'window') await guardOrcaTab(true)
    const annotations = o.annotations && parseAnnotations(o.annotations)
    if (annotations && o.video) throw new ProofError('invalid', 'Annotations require still-frame capture. Start without --video.')
    if (o.source === 'window' && annotations?.some(a => a.selector)) throw new ProofError('invalid', 'Selector annotations require a browser tab')
    const annotatedSource = o.source === 'window' ? 'window' : 'browser'
    const settings = o.auto ? recorderSettings(annotations || smooth ? { ...o, source: smooth ? 'browser' : annotatedSource } : o) : null
    const current = await active()
    if (current && !o.force) {
      throw new ProofError(
        'session_active',
        `A session is already recording (${current.id}, ${current.frames.length} frame${current.frames.length === 1 ? '' : 's'})`,
        'Snap more frames, finish it, cancel it, or start again with --force to discard it.'
      )
    }
    await ensureDir()
    const oldId = current?.id ?? (await activeId())
    const old = oldId ? await readSession(oldId) : null
    await stopRecorder(oldId)
    await killVideo(oldId)
    await releaseOrcaTab(old)
    await dropActive(oldId)
    const startedAt = now()
    const session: Session = {
      id: `${stamp(startedAt)}-${randomBytes(3).toString('hex')}`,
      startedAt,
      worktree: root,
      branch: await branch(),
      ...(o.auto && { captureMode: smooth ? 'smooth' as const : o.video ? 'video' as const : 'automatic' as const }),
      ...(smooth && { smooth: { url: smooth.url ?? null, viewport: { ...SMOOTH_VIEWPORT }, port: null, chromePid: null, profile: smooth.profile ?? null, profileDir } }),
      ...(o.allowDefaultProfile && { allowDefaultProfile: true }),
      ...(annotations && { annotations, annotationSource: annotatedSource }),
      frames: [],
      recorder: null,
      pointer: [],
      video: null,
    }
    if (o.orcaProfile) {
      try {
        session.orcaTab = await openOrcaTab(run, orcaBin, root, { profile: o.orcaProfile.profile, url: o.orcaProfile.url ?? null, label: `gif-proof ${session.id}`, allowDefault: o.allowDefaultProfile })
      } catch (err) {
        if (err instanceof ProfileRefused) throw new ProofError('invalid', err.message, err.hint)
        throw new ProofError('capture_failed', (err as Error).message, 'Check that Orca is running with `gif-proof doctor`.')
      }
    }
    try {
      await mkdir(sessionDir(session.id))
      await writeJsonAtomic(sessionFile(session.id), session)
      await writeJsonAtomic(activeFile, { sessionId: session.id })
    } catch (err) {
      await releaseOrcaTab(session)
      throw err
    }
    if (!settings) return session
    // The settings go in first (pid 0), so the recorder can read them as soon as it runs.
    session.recorder = { pid: 0, startedAt, ...settings }
    await writeJsonAtomic(sessionFile(session.id), session)
    let pid: number
    try {
      pid = spawnRecorder(session, settings)
    } catch (err) {
      await releaseOrcaTab(session)
      await dropActive(session.id)
      throw new ProofError('invalid', `Could not start the recorder: ${(err as Error).message}`)
    }
    let updated = await updateSession(session.id, (s) => {
      s.recorder = { pid, startedAt, ...settings }
    })
    if (smooth) return live(await waitSmooth(session.id, pid))
    if (o.video) {
      const v = await startVideo(session.id, settings)
      updated =
        (await updateSession(session.id, (s) => {
          if ('video' in v) s.video = v.video
          else s.videoUnavailable = v.unavailable
        })) ?? updated
    }
    return live(updated ?? session)
  }

  /**
   * Starts the screen recording beside the stills. Never throws: anything that keeps video
   * from recording comes back as one plain sentence, and the session records stills only.
   */
  async function startVideo(id: string, settings: Omit<Recorder, 'pid' | 'startedAt'>): Promise<{ video: VideoRecording } | { unavailable: string }> {
    const sdir = sessionDir(id)
    try {
      const avail = await sc.detect(run)
      if (!avail.ok) return { unavailable: avail.reason }
      // The check still is what the stills record: the tab, or the Orca window.
      const still = async (): Promise<{ file: string; at: number } | null> => {
        const dest = path.join(sdir, `confirm-${randomBytes(3).toString('hex')}.png`)
        const sources: Exclude<CaptureSource, 'auto'>[] = settings.source === 'auto' ? ['browser', 'window'] : [settings.source]
        for (const src of sources) {
          // The screencast locator searches offsets from the request start.
          const at = now()
          if ((await captureFrom(src, dest, undefined)).ok) return { file: dest, at }
        }
        return null
      }
      const h = await sc.start({
        backend: avail.backend,
        file: path.join(sdir, 'screen'),
        fps: VIDEO_FPS,
        maxSeconds: settings.maxSeconds,
        watchDir: sdir,
        confirm: { run, still },
      })
      return { video: { backend: h.backend, pid: h.pid, file: h.file, startedAt: h.startedAt, log: h.log, scale: h.located?.scale ?? null } }
    } catch (err) {
      const msg = String((err as Error)?.message ?? err)
      // Mutter refuses new recordings while the screen is locked.
      if (/session creation inhibited/i.test(msg)) return { unavailable: 'GNOME is not allowing screen recording right now, most likely because the screen is locked.' }
      return { unavailable: sentence(msg) }
    } finally {
      for (const name of await readdir(sdir).catch(() => [] as string[])) {
        if (/^confirm-[0-9a-f]+\.png$/.test(name)) await rm(path.join(sdir, name), { force: true })
      }
    }
  }

  /**
   * Waits until the smooth recorder's browser answers (and the start page has loaded), then
   * checks that source-level redaction holds. On failure the session is dropped and start fails.
   */
  async function waitSmooth(id: string, pid: number): Promise<Session> {
    const end = now() + 45_000
    let why = 'The recording browser did not start in time.'
    for (;;) {
      const s = await readSession(id)
      if (s?.smooth?.port) {
        if (s.annotations?.some((a) => a.kind === 'redact' && a.selector)) {
          const ok = await smoothVerifyRedaction(s.smooth.port).catch(() => false)
          if (!ok) {
            why = 'The redaction could not be confirmed on the page, so nothing was recorded.'
            break
          }
        }
        return s
      }
      if (s?.recorderStopped) {
        why = s.recorderStopped.reason
        break
      }
      if (!isAlive(pid)) {
        why = 'The recorder exited before its browser started.'
        break
      }
      if (now() >= end) break
      await new Promise((r) => setTimeout(r, 100))
    }
    await stopRecorder(id).catch(() => {})
    await dropActive(id)
    throw new ProofError('capture_failed', why, 'Check the URL loads in Chrome, or record the Orca tab in stills with `start --steps`.')
  }

  async function smoothReady(sessionId: string, info: { port: number; pid: number; profileDir?: string }): Promise<void> {
    await updateSession(sessionId, (s) => {
      if (s.smooth) {
        s.smooth.port = info.port
        s.smooth.chromePid = info.pid
        if (info.profileDir) s.smooth.profileDir = info.profileDir
      }
    })
  }

  async function act(verb: ActVerb, args: string[]) {
    const s = await active()
    if (!s) throw new ProofError('no_session', 'No session is recording', 'Start one with `gif-proof start --url <page>`.')
    if (s.captureMode !== 'smooth') {
      throw new ProofError('invalid', 'act drives the smooth recording browser, and this session records the Orca tab in stills', 'Drive it with orca goto, click and fill, or start a smooth session (the default).')
    }
    if (!s.recorder || !s.smooth?.port) throw new ProofError('capture_failed', 'The recording browser is not running', 'Run `gif-proof status`; start again if the recorder stopped.')
    try {
      return await smoothAct({ sdir: sessionDir(s.id), port: s.smooth.port, annotations: s.annotations ?? [], verb, args })
    } catch (err) {
      throw new ProofError('capture_failed', `act ${verb} failed: ${(err as Error).message}`)
    }
  }

  /** A snap in a smooth session: a still of the recording browser, held in the GIF with its label. */
  async function smoothSnap(session: Session, label: string | null, step: Annotation[]): Promise<SnapResult> {
    const port = session.smooth?.port
    if (!port || !session.recorder) throw new ProofError('capture_failed', 'The recording browser is not running', 'Run `gif-proof status`; start again if the recorder stopped.')
    const scratch = await captureScratch()
    const tmp = path.join(scratch, 'capture.png')
    try {
      return await withCapturePending(session.id, tmp, async () => {
        let still: Awaited<ReturnType<typeof smoothStill>>
        try {
          still = await smoothStill(port, step)
        } catch (err) {
          throw new ProofError('capture_failed', `No still captured: ${(err as Error).message}`)
        }
        const at = now()
        await writeFile(tmp, still.png, { mode: 0o600 })
        // Selector marks from start are drawn by the page; box redactions are painted here too.
        const marks = [...still.resolved, ...(session.annotations ?? []).filter((a) => a.kind === 'redact' && a.box)]
        if (marks.length) await renderAnnotations({ run, root, orcaBin, ffmpegBin, pluginKey }, tmp, marks, { discardSource: true })
        return await keep(session.id, tmp, { at, label, source: 'browser', auto: false, sig: null, page: null })
      })
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  async function checkFfmpeg(): Promise<void> {
    const res = await run(ffmpegBin, ['-version'], { timeoutMs: 15_000 })
    const problem = ffmpegProblem(res.code, res.stdout)
    if (problem) throw new ProofError('ffmpeg_missing', `${problem} (${ffmpegBin})`, installHint())
  }

  async function preflight(): Promise<Preflight> {
    const [ver, filters, orca, video] = await Promise.all([
      run(ffmpegBin, ['-version'], { timeoutMs: 15_000 }),
      run(ffmpegBin, ['-hide_banner', '-filters'], { timeoutMs: 15_000 }),
      run(orcaBin, ['status', '--json'], { timeoutMs: 15_000 }),
      sc.detect(run).catch((err: Error) => ({ ok: false as const, reason: `The video recording check failed: ${err?.message ?? err}` })),
    ])
    const problem = ffmpegProblem(ver.code, ver.stdout)
    const ok = problem === null
    const version = ver.code === 0 ? (/ffmpeg version (\S+)/.exec(ver.stdout)?.[1] ?? ver.stdout.split('\n')[0].trim()) || null : null
    const drawtext = ok && filters.code === 0 && /^\s*\S+\s+drawtext\s/m.test(filters.stdout)
    let orcaOk = false
    try {
      orcaOk = orca.code === 0 && JSON.parse(orca.stdout).ok === true
    } catch {}
    const screencast = { ok: video.ok, backend: video.ok ? video.backend : null, reason: video.reason }
    const hint = ok ? null : version ? `${problem}. Install FFmpeg 7.0 or newer.\n${installHint()}` : installHint()
    return { screencast, ffmpeg: { ok, version, drawtext, hint }, orca: { ok: orcaOk } }
  }

  /** Captures into `dest` from one concrete source. */
  async function captureFrom(source: Exclude<CaptureSource, 'auto'>, dest: string, file: string | undefined, acquired?: () => void): Promise<CaptureOutcome> {
    // A refusal is thrown, not returned: `auto` must not fall back to the window around it.
    // The capture targets the page that was checked, never whichever tab is active by then.
    const page = source === 'browser' ? await guardOrcaTab() : undefined
    if (page === null) return { ok: false, reason: 'browser_no_tab: no browser tab open in this worktree', code: 'browser_no_tab' }
    const env: CaptureEnv = { run, root, orcaBin, ffmpegBin, pluginKey, acquired, ...(page && { page }) }
    try {
      if (source === 'browser') return await captureBrowser(env, dest)
      if (source === 'window') return await captureWindow(env, dest)
      return await captureFile(env, file as string, dest)
    } catch (err) {
      return { ok: false, reason: (err as Error).message }
    }
  }

  /** Captures into `dest`; `auto` tries the browser, then the window. Throws on failure. */
  async function captureAny(source: CaptureSource, dest: string, file: string | undefined, acquired?: () => void): Promise<Exclude<CaptureSource, 'auto'>> {
    if (source === 'auto') {
      const b = await captureFrom('browser', dest, undefined, acquired)
      if (b.ok) return 'browser'
      const w = await captureFrom('window', dest, undefined, acquired)
      if (w.ok) return 'window'
      throw new ProofError('capture_failed', `No frame captured. Browser: ${b.reason}. Window: ${w.reason}.`, 'Save a screenshot yourself and pass it with --file <image>.')
    }
    const r = await captureFrom(source, dest, file, acquired)
    if (!r.ok) {
      if (r.code === 'ffmpeg_missing') throw new ProofError('ffmpeg_missing', r.reason, installHint())
      throw new ProofError('capture_failed', `No frame captured from ${source}: ${r.reason}`, 'Save a screenshot yourself and pass it with --file <image>.')
    }
    return source
  }

  /** All stills sample one acquisition clock before verification/copy/render work.
   * An annotated auto source stays on the browser even when capture fails. */
  async function captureFrame(source: CaptureSource, dest: string, file: string | undefined, annotations: Annotation[], sample: () => number, acquired: (at: number) => Promise<void>) {
    const env = { run, root, orcaBin, ffmpegBin, pluginKey, ...(recordingPage && { page: recordingPage }) }
    try {
      if (annotations.some(a => a.selector)) {
        if (source !== 'auto' && source !== 'browser') throw new ProofError('invalid', 'Selector annotations require a browser tab')
        const page = await guardOrcaTab()
        if (page === null) throw new ProofError('capture_failed', 'No browser tab is open in this worktree')
        const at = await captureAnnotatedBrowser({ ...env, ...(page && { page }) }, dest, annotations, sample, acquired)
        return { source: 'browser' as const, at }
      }
      let at: number | undefined
      const used = await captureAny(annotations.length && source === 'auto' ? 'browser' : source, dest, file, () => { at = sample() })
      if (at === undefined) throw new Error('Capture did not report an acquisition time')
      await acquired(at)
      if (annotations.length) await renderAnnotations(env, dest, annotations, { discardSource: true })
      return { source: used, at }
    } catch (err) {
      if (err instanceof ProofError) throw err
      throw new ProofError('capture_failed', (err as Error).message)
    }
  }

  /**
   * The change signature of a captured PNG: its size (8 bytes) and a SIG_WIDTH x SIG_HEIGHT
   * grey thumbnail from ffmpeg; without ffmpeg, a SHA-256 of the file (exact match only).
   */
  async function signature(sdir: string, png: string): Promise<Uint8Array | null> {
    const bytes = await readFile(path.join(sdir, png)).catch(() => null)
    if (!bytes) return null
    const size = pngSize(bytes)
    const head = Buffer.alloc(8)
    head.writeUInt32BE(size?.width ?? 0, 0)
    head.writeUInt32BE(size?.height ?? 0, 4)
    const sigFile = `${png}.sig`
    try {
      const res = await run(ffmpegBin, signatureArgs(png, sigFile), { cwd: sdir, timeoutMs: 30_000 })
      const thumb = res.code === 0 ? await readFile(path.join(sdir, sigFile)).catch(() => null) : null
      if (thumb && thumb.length === SIG_WIDTH * SIG_HEIGHT) return Buffer.concat([Buffer.from('G'), head, thumb])
    } finally {
      await rm(path.join(sdir, sigFile), { force: true })
    }
    return Buffer.concat([Buffer.from('H'), head, createHash('sha256').update(bytes).digest()])
  }

  function changed(last: Uint8Array | null, next: Uint8Array): boolean {
    if (!last) return true
    // Different kinds (thumbnail vs hash) or sizes: always a change.
    if (last[0] !== next[0] || last.length !== next.length || Buffer.compare(Buffer.from(last.subarray(0, 9)), Buffer.from(next.subarray(0, 9))) !== 0) return true
    if (next[0] === 'H'.charCodeAt(0)) return Buffer.compare(Buffer.from(last), Buffer.from(next)) !== 0
    return visiblyChanged(last.subarray(9), next.subarray(9))
  }

  const lastSigFile = (sdir: string) => path.join(sdir, 'last.sig')
  const lastPageFile = (sdir: string) => path.join(sdir, 'page.json')

  /** The worktree's current browser tab URL and title, via `orca tab current`; null on failure. */
  async function currentPage(): Promise<{ url: string; title: string } | null> {
    if (recordingPage) {
      const res = await run(orcaBin, ['tab', 'show', '--page', recordingPage, '--worktree', `path:${root}`, '--json'], { cwd: root, timeoutMs: 10_000 })
      try {
        const r = JSON.parse(res.stdout)?.result
        const tab = r?.tab ?? r
        if (tab && typeof tab.url === 'string') return { url: tab.url, title: typeof tab.title === 'string' ? tab.title : '' }
      } catch {}
      return null
    }
    const res = await run(orcaBin, ['tab', 'current', '--worktree', `path:${root}`, '--json'], { cwd: root, timeoutMs: 10_000 })
    try {
      const tab = JSON.parse(res.stdout)?.result?.tab
      if (tab && typeof tab.url === 'string') return { url: tab.url, title: typeof tab.title === 'string' ? tab.title : '' }
    } catch {}
    return null
  }

  type PendingCapture = { sessionId: string; at?: number }
  const pendingFile = (tmp: string) => path.join(path.dirname(tmp), 'pending.json')

  /**
   * Register every capture in its existing PID-owned scratch; no session.json writes
   * on unchanged ticks. A successful keep/drop removes the marker under the session
   * lock. Failure and dead-process cleanup remove the whole scratch.
   */
  async function withCapturePending<T>(sid: string, tmp: string, fn: (sample: () => number, acquired: (at: number) => Promise<void>) => Promise<T>): Promise<T> {
    if (!(await exists(sessionFile(sid)))) throw new ProofError('no_session', 'The session ended while the frame was captured')
    captureClocks.set(tmp, null)
    try {
      await writeJsonAtomic(pendingFile(tmp), { sessionId: sid })
      return await fn(() => {
        const at = now()
        captureClocks.set(tmp, at)
        return at
      }, async at => {
        await writeJsonAtomic(pendingFile(tmp), { sessionId: sid, at } satisfies PendingCapture)
      })
    } finally {
      // Until scratch is gone, an unreadable local clock is conservative for other
      // captures. Successful commits/drop have already removed the marker.
      captureClocks.delete(tmp)
    }
  }

  async function pendingPredecessor(sid: string, token: string, at: number, latestAt: number) {
    const couldPrecede = (stamp: number | undefined) => stamp === undefined || (stamp >= latestAt && stamp < at)
    const candidates = (await entriesIfPresent(dir)).flatMap(name => {
      const owner = /^\.capture-(\d+)-[A-Za-z0-9]{6}$/.exec(name)
      if (!owner || Number(owner[1]) <= 0 || !defaultIsAlive(Number(owner[1]))) return []
      const tmp = path.join(dir, name, 'capture.png')
      return tmp === token ? [] : [tmp]
    })
    const pending = await Promise.all(candidates.map(async tmp => {
      const marker = await readJson<PendingCapture>(pendingFile(tmp))
      if (marker?.sessionId !== sid) return false
      // In this process the sample is synchronous. Not yet acquired means its
      // eventual response will occur later; don't defeat the normal overlap-three
      // static-page dedup. For another process an unpublished clock is ambiguous.
      if (captureClocks.has(tmp)) {
        const stamp = captureClocks.get(tmp)
        return stamp !== null && couldPrecede(stamp)
      }
      return couldPrecede(marker.at)
    }))
    return pending.some(Boolean)
  }

  type KeepInput = {
    videoRequestedAt?: number
    at: number
    label: string | null
    source: Exclude<CaptureSource, 'auto'>
    auto: boolean
    sig: Uint8Array | null
    page: { url: string; title: string } | null
  }

  async function dedupState(sdir: string, s: Session, token: string, at: number, sig: Uint8Array | null) {
    const latest = s.frames.at(-1)
    const isNewest = !latest || at >= latest.at
    // Only scan the pending captures if the signature would otherwise be dropped.
    const last = isNewest && sig ? await readFile(lastSigFile(sdir)).catch(() => null) : null
    const duplicate = !!sig && !!last && !changed(last, sig) &&
      !(await pendingPredecessor(s.id, token, at, latest?.at ?? -Infinity))
    return { isNewest, duplicate }
  }

  async function recordDrop(s: Session, token: string): Promise<AutoSnapResult> {
    await rm(pendingFile(token), { force: true })
    return { session: live(s), frame: null, warnings: [] }
  }

  // Page metadata is an external CLI call. Check dedup before querying it, and
  // recheck at commit because another process can publish a frame in between.
  async function dropBeforePage(sid: string, token: string, at: number, sig: Uint8Array | null): Promise<AutoSnapResult | null> {
    const sdir = sessionDir(sid)
    if (!(await exists(sdir))) throw new ProofError('no_session', 'The session ended while the frame was captured')
    return withLock(sdir, async () => {
      const s = await readSession(sid)
      if (!s) throw new ProofError('no_session', 'The session ended while the frame was captured')
      const { duplicate } = await dedupState(sdir, s, token, at, sig)
      return duplicate ? recordDrop(s, token) : null
    })
  }

  /**
   * Commit keep/drop, numbering and signature/page state under the same session lock
   * across stores. A late result still belongs at its acquisition time, but cannot
   * replace dedup metadata for a chronologically later frame.
   */
  async function keep(sid: string, tmp: string, k: KeepInput & { auto: false }): Promise<SnapResult>
  async function keep(sid: string, tmp: string, k: KeepInput & { auto: true }): Promise<AutoSnapResult>
  async function keep(sid: string, tmp: string, k: KeepInput): Promise<AutoSnapResult> {
    const sdir = sessionDir(sid)
    if (!(await exists(sdir))) throw new ProofError('no_session', 'The session ended while the frame was captured')
    return withLock(sdir, async () => {
      const s = await readSession(sid)
      if (!s) throw new ProofError('no_session', 'The session ended while the frame was captured')
      const { isNewest, duplicate } = await dedupState(sdir, s, tmp, k.at, k.auto ? k.sig : null)
      // An older capture or one with an unresolved predecessor cannot safely be
      // discarded against the last committed signature.
      if (duplicate) return recordDrop(s, tmp)
      let label = k.label
      if (k.auto && k.page) {
        const prev = await readJson<{ url?: string; title?: string }>(lastPageFile(sdir))
        if (!prev || prev.url !== k.page.url || prev.title !== k.page.title) {
          label = k.page.title.replace(/\s+/g, ' ').trim().slice(0, 200) || null
        }
      }
      const names = await readdir(sdir).catch(() => [] as string[])
      const nums = [...s.frames.map((f) => f.file), ...names]
        .map((f) => /^frame-(\d+)\.png$/.exec(f)?.[1])
        .filter((x): x is string => !!x)
        .map(Number)
      const name = frameName(Math.max(0, ...nums) + 1)
      // If a process stops mid-commit, a missing signature is conservative; a stale
      // signature for the old latest frame could incorrectly discard the next capture.
      if (isNewest) await rm(lastSigFile(sdir), { force: true })
      await rename(tmp, path.join(sdir, name))
      const frame: Frame = {
        file: name, label, at: k.at, timing: 'acquisition', source: k.source, auto: k.auto,
        ...(k.videoRequestedAt !== undefined && { videoRequestedAt: k.videoRequestedAt }),
      }
      s.frames = [...s.frames, frame].sort((a, b) => a.at - b.at || a.file.localeCompare(b.file))
      await writeJsonAtomic(sessionFile(sid), s)
      if (isNewest) {
        if (k.sig) await writeFile(lastSigFile(sdir), k.sig).catch(() => rm(lastSigFile(sdir), { force: true }).catch(() => {}))
        if (k.page) await writeJsonAtomic(lastPageFile(sdir), k.page).catch(() => {})
      }
      await rm(pendingFile(tmp), { force: true })
      return { session: live(s), frame, warnings: [] }
    })
  }

  async function snap(o: SnapOptions = {}): Promise<SnapResult> {
    const source: CaptureSource = o.source ?? (o.file ? 'file' : 'auto')
    if (o.file && source !== 'file') throw new ProofError('invalid', `--file cannot be used with source ${source}`)
    if (source === 'file' && !o.file) throw new ProofError('invalid', 'source file needs a file to copy', 'Pass --file <image>.')
    if (!['auto', 'browser', 'window', 'file'].includes(source)) throw new ProofError('invalid', `Unknown source ${source}`, 'Use auto, browser, window or file.')
    const file = o.file ? path.resolve(root, o.file) : undefined
    if (file && !(await exists(file))) throw new ProofError('invalid', `No such file: ${file}`)
    const label = o.label?.replace(/\s+/g, ' ').trim().slice(0, 200) || null

    let session = await active()
    if (!session) {
      if (!o.autoStart) throw new ProofError('no_session', 'No session is recording', 'Start one with `gif-proof start`.')
      session = await start()
    }
    const step = o.annotations ? parseAnnotations(o.annotations) : []
    if (session.captureMode === 'smooth') {
      if (file || (source !== 'auto' && source !== 'browser')) throw new ProofError('invalid', 'A smooth session snaps its own browser; --source and --file do not apply', 'Record stills with `start --steps` to add images.')
      if (step.some((a) => a.kind === 'redact')) throw new ProofError('invalid', 'Set redactions on start so every frame is protected')
      return smoothSnap(session, label, step)
    }
    if (step.length && (session.captureMode === 'video' || session.video)) throw new ProofError('invalid', 'Annotations require still-frame capture')
    if (step.some(a => a.kind === 'redact') && (session.captureMode === 'automatic' || session.recorder || session.recorderStopped)) {
      throw new ProofError('invalid', 'Set automatic redactions on start so every capture is protected')
    }
    const annotations = [...(session.annotations ?? []), ...step]
    const effectiveSource = source === 'auto' && session.annotationSource ? session.annotationSource : source
    recordingPage = session.orcaTab?.pageId ?? null
    allowPersonal = session.allowDefaultProfile === true
    if (session.captureMode === 'automatic' && session.annotations?.some(a => a.kind === 'redact') &&
        effectiveSource !== session.annotationSource) {
      throw new ProofError('invalid', 'Use the recording source for this redacted session so the mask stays in its coordinate space')
    }
    const sid = session.id
    const scratch = await captureScratch()
    const tmp = path.join(scratch, 'capture.png')
    try {
      return await withCapturePending(sid, tmp, async (sample, acquired) => {
        const videoRequestedAt = session.video || session.captureMode === 'video' ? now() : undefined
        const captured = await captureFrame(effectiveSource, tmp, file, annotations, sample, acquired)
        // Remember what this frame looks like, so the recorder does not take it again.
        const sig = session.recorder ? await signature(scratch, 'capture.png') : null
        const page = session.recorder && captured.source === 'browser' && !annotations.some(a => a.kind === 'redact') ? await currentPage() : null
        return await keep(sid, tmp, { ...captured, videoRequestedAt, label, auto: false, sig, page })
      })
    } finally {
      await rm(scratch, { recursive: true, force: true })
    }
  }

  /**
   * Recorder ticks may overlap. Queue their decisions when the screenshot response
   * arrives, rather than when the request starts, so ordinary static-page overlap
   * still deduplicates and an acquisition that overtakes another cannot reorder it.
   */
  let decided: Promise<void> = Promise.resolve()
  function reserveDecision() {
    const previous = decided
    let release!: () => void
    const mine = new Promise<void>(r => { release = r })
    decided = previous.then(() => mine)
    return { previous, release }
  }

  async function autoSnap(o: { source?: CaptureSource } = {}): Promise<AutoSnapResult> {
    let turn: ReturnType<typeof reserveDecision> | undefined
    let scratch: string | null = null
    try {
      const id = await activeId()
      const stored = id ? await readSession(id) : null
      if (!id || !stored) throw new ProofError('no_session', 'No session is recording', 'Start one with `gif-proof start`.')
      const source = o.source ?? stored.recorder?.source ?? 'auto'
      if (source === 'file') throw new ProofError('invalid', 'The recorder cannot capture from a file')
      recordingPage = stored.orcaTab?.pageId ?? null
      allowPersonal = stored.allowDefaultProfile === true
      scratch = await captureScratch()
      const tmp = path.join(scratch, 'capture.png')
      const captureDir = scratch
      return await withCapturePending(id, tmp, async (sample, acquired) => {
        const videoRequestedAt = stored.video || stored.captureMode === 'video' ? now() : undefined
        const captured = await captureFrame(source, tmp, undefined, stored.annotations ?? [], () => {
          const at = sample()
          // A failed browser attempt may fall back to a window. Release its old
          // position and reserve at the successful source's acquisition response.
          turn?.release()
          turn = reserveDecision()
          return at
        }, acquired)
        const sig = await signature(captureDir, 'capture.png')
        await turn?.previous
        let page: { url: string; title: string } | null = null
        if (captured.source === 'browser' && !stored.annotations?.some(a => a.kind === 'redact')) {
          const dropped = await dropBeforePage(id, tmp, captured.at, sig)
          if (dropped) return dropped
          page = await currentPage()
        }
        return await keep(id, tmp, { ...captured, videoRequestedAt, label: null, auto: true, sig, page })
      })
    } finally {
      try {
        if (scratch) await rm(scratch, { recursive: true, force: true })
      } finally {
        // Even a failed capture releases any acquisition slot it reserved.
        turn?.release()
      }
    }
  }

  /** Drains the page's pointer events into session.json. Silent on any failure: no data, no error. */
  async function pollPointer(sessionId: string): Promise<number> {
    try {
      const stored = await readSession(sessionId)
      recordingPage = stored?.orcaTab?.pageId ?? null
      allowPersonal = stored?.allowDefaultProfile === true
      // The pointer script runs in the page: only in a tab a capture may record.
      const page = await guardOrcaTab()
      if (page === null) return 0
      const sentAt = now()
      const res = await run(orcaBin, pointerEvalArgs(root, page), { cwd: root, timeoutMs: 5_000 })
      const gotAt = now()
      if (res.code !== 0) return 0
      const events = parsePointerReply(res.stdout, sentAt, gotAt)
      if (!events?.length) return 0
      let added = 0
      await updateSession(sessionId, (s) => {
        // The page keeps its listeners after a session ends: events from before this one are stale.
        const fresh = thinPointer(events.filter((e) => e.at >= s.startedAt), s.pointer[s.pointer.length - 1] ?? null)
        added = fresh.length
        s.pointer = [...s.pointer, ...fresh].sort((a, b) => a.at - b.at)
      })
      return added
    } catch {
      return 0
    }
  }

  async function sidecars(): Promise<Sidecar[]> {
    const names = await readdir(dir).catch(() => [] as string[])
    const out: Sidecar[] = []
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'active.json') continue
      const s = await readJson<Sidecar>(path.join(dir, name))
      if (s && typeof s.id === 'string' && `${s.id}.json` === name) out.push(s)
    }
    return out
  }

  async function toProof(s: Sidecar): Promise<Proof | null> {
    const gif = path.join(dir, `${s.id}.gif`)
    const st = await stat(gif).catch(() => null)
    if (!st?.isFile()) return null
    return {
      id: s.id,
      path: gif,
      embedPath: s.embedPath || (typeof s.copy === 'string' && inRoot(s.copy) ? s.copy : toPosix(path.relative(root, gif))),
      createdAt: s.createdAt,
      worktree: root,
      worktreeName: path.basename(root),
      branch: s.branch ?? null,
      frameCount: s.frameCount,
      fps: s.fps,
      durationMs: typeof s.durationMs === 'number' ? s.durationMs : 0,
      width: s.width,
      height: s.height,
      bytes: st.size,
      labels: Array.isArray(s.labels) ? s.labels : [],
      sessionId: s.sessionId,
      video: await videoOf(s),
    }
  }

  /** The proof's MP4 as the sidecar records it, while the file is there. */
  async function videoOf(s: Sidecar): Promise<ProofVideo | null> {
    const v = s.video
    if (!v || typeof v.file !== 'string' || v.file !== `${s.id}.mp4`) return null
    const file = path.join(dir, v.file)
    const st = await stat(file).catch(() => null)
    if (!st?.isFile()) return null
    return { path: file, bytes: st.size, fps: v.fps, durationMs: v.durationMs, width: v.width, height: v.height }
  }

  async function list(): Promise<Proof[]> {
    const proofs = (await Promise.all((await sidecars()).map(toProof))).filter((p): p is Proof => p !== null)
    return proofs.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  }

  /** The GIF name and, for an `out` with a folder part, where its copy goes. */
  async function target(out: string | undefined, createdAt: number): Promise<{ id: string; copy: string | null }> {
    if (out === undefined || out === '') {
      const base = `proof-${stamp(createdAt)}`
      for (let i = 1; ; i++) {
        const id = i === 1 ? base : `${base}-${i}`
        if (!(await exists(path.join(dir, `${id}.gif`))) && !(await exists(path.join(dir, `${id}.json`)))) return { id, copy: null }
      }
    }
    const withExt = /\.gif$/i.test(out) ? out : `${out}.gif`
    const hasFolder = /[\\/]/.test(withExt)
    const id = path.basename(withExt).replace(/\.gif$/i, '')
    if (!NAME_RE.test(id) || id === 'active') {
      throw new ProofError('invalid', `Bad proof name: ${path.basename(withExt)}`, 'Use letters, digits, dot, dash and underscore, e.g. --out login-flow.gif.')
    }
    if (!hasFolder) return { id, copy: null }
    const copy = path.resolve(root, withExt)
    if (!inRoot(path.relative(root, copy))) {
      throw new ProofError('invalid', `The copy ${copy} is outside the worktree ${root}`, 'Give --out a path inside the worktree, e.g. docs/proofs/login-flow.gif.')
    }
    return { id, copy }
  }

  /** The absolute path of a root-relative path, or null when it points outside the root. */
  function inRoot(rel: unknown): string | null {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel)) return null
    const abs = path.resolve(root, rel)
    const back = path.relative(root, abs)
    if (!back || back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) return null
    return abs
  }

  /** Runs `fn` over `items` with at most `limit` at a time, in order of results. */
  async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
    const out: R[] = new Array(items.length)
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i], i)
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return out
  }

  function finishOptions(o: FinishOptions): { fps: number | null; maxHoldMs: number; cursor: boolean; maxWidth: number } {
    const fps = o.fps ?? null
    if (fps !== null && (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 0.1 || fps > 30)) {
      throw new ProofError('invalid', `fps must be between 0.1 and 30, got ${fps}`)
    }
    const maxHoldMs = o.maxHoldMs ?? DEFAULT_MAX_HOLD_MS
    if (typeof maxHoldMs !== 'number' || !Number.isFinite(maxHoldMs) || maxHoldMs < 100) throw new ProofError('invalid', `maxHoldMs must be at least 100, got ${maxHoldMs}`)
    const maxWidth = o.maxWidth ?? DEFAULT_MAX_WIDTH
    if (!Number.isInteger(maxWidth) || maxWidth < 64) throw new ProofError('invalid', `maxWidth must be a whole number of pixels, at least 64, got ${maxWidth}`)
    return { fps, maxHoldMs, cursor: o.cursor !== false, maxWidth }
  }

  /**
   * Cuts the proof from the session's screen recording: stops it, finds the page in it with
   * two kept stills far apart, and renders `<sdir>/cut.mp4` and `cut.gif`. Any miss answers
   * why, and the caller builds the GIF from the stills. Never uses the recording without a
   * verified hit, because a wrong crop would publish whatever else was on screen.
   */
  async function cutVideo(
    video: VideoRecording,
    captures: Frame[],
    sdir: string,
    maxWidth: number
  ): Promise<{ ok: true; mp4: MediaInfo; gif: MediaInfo; warnings: string[] } | { ok: false; reason: string }> {
    const msg = (err: unknown) => String((err as Error)?.message ?? err).replace(/\.$/, '')
    let file: string
    try {
      if (await helperRunning(video)) file = (await sc.stop(handle(video))).file
      else {
        // Stopped already (a limit, the recorder, an earlier finish): never signal its old pid.
        const log = await readFile(video.log, 'utf8').catch(() => '')
        const stopped = log.split('\n').filter((l) => /"event"\s*:\s*"stopped"/.test(l)).at(-1)
        let named: unknown = null
        try {
          named = stopped ? JSON.parse(stopped).file : null
        } catch {}
        file = typeof named === 'string' && named ? named : video.file
        const size = (await stat(file).catch(() => null))?.size ?? 0
        if (!size) throw new Error(`the recording ${file} is missing or empty`)
      }
    } catch (err) {
      return { ok: false, reason: `the recording is missing or unreadable (${msg(err)})` }
    }
    // Video search offsets, cut bounds and subtitle starts have always used request
    // times. Keep that timeline independent of still GIF acquisition ordering.
    const frames = captures.map(f => ({ ...f, at: f.videoRequestedAt ?? f.at }))
      .sort((a, b) => a.at - b.at || a.file.localeCompare(b.file))
    const endAt = now()
    const sizes = await Promise.all(frames.map(async (f) => pngSize(await readFile(path.join(sdir, f.file)).catch(() => new Uint8Array()))))
    const m = locateMoments(frames, (i) => sizes[i], video.startedAt, endAt)
    if (!m) return { ok: false, reason: 'no still stayed on screen long enough to find the page in the recording' }
    const tools = { ffmpegBin, ffprobeBin }
    let hit: Awaited<ReturnType<ScreencastFns['locate']>>
    try {
      hit = await sc.locate(run, {
        ...tools,
        video: file,
        still: path.join(sdir, m.first.frame.file),
        atMs: m.first.atMs,
        scale: video.scale ?? undefined,
        verify: { still: path.join(sdir, m.verify.frame.file), atMs: m.verify.atMs },
      })
    } catch (err) {
      return { ok: false, reason: `the recording could not be searched (${msg(err)})` }
    }
    if (!hit.ok) return { ok: false, reason: `the page was not found in the recording (${hit.reason})` }
    const { fromMs, toMs } = cutRange(frames, video.startedAt, 0)
    try {
      const r = await sc.render(run, {
        ...tools,
        video: file,
        crop: { x: hit.x, y: hit.y, width: hit.width, height: hit.height },
        fromMs,
        toMs,
        captions: videoCaptions(frames, video.startedAt),
        clockStart: video.startedAt,
        maxWidth,
        fps: VIDEO_FPS,
        out: path.join(sdir, 'cut'),
      })
      return { ok: true, ...r }
    } catch (err) {
      return { ok: false, reason: `the video could not be cut (${msg(err)})` }
    }
  }

  /**
   * Stops the screen recording, when it still runs, and deletes the raw recording and its
   * log. Runs at the end of every successful finish, kept frames or not.
   */
  async function dropVideo(video: VideoRecording): Promise<void> {
    if (await helperRunning(video)) await stopProcess(video.pid).catch(() => {})
    const base = video.file.replace(/\.(mp4|mkv|webm)$/i, '')
    for (const f of [video.file, video.log, `${base}.mp4`, `${base}.mkv`, `${base}.webm`]) await rm(f, { force: true }).catch(() => {})
  }

  async function finish(o: FinishOptions = {}): Promise<Proof> {
    // Sweep dead owners even when validation/no-frames/missing ffmpeg prevents encoding.
    await scrubAbandonedCaptures()
    const opt = finishOptions(o)
    const noFrames = () => new ProofError('no_frames', 'The session has no frames yet', 'Capture at least one with `gif-proof snap --label "..."`.')
    const before = await active()
    if (!before) throw new ProofError('no_session', 'No session is recording', 'Start one with `gif-proof start`, then snap frames.')
    if (opt.fps !== null && before.video) {
      throw new ProofError('invalid', 'This session records video, which keeps its own timing, so fps does not apply', 'Finish without --fps.')
    }
    const smooth = before.captureMode === 'smooth'
    if (opt.fps !== null && smooth) throw new ProofError('invalid', 'A smooth session plays at its own steady rate, so fps does not apply', 'Finish without --fps.')
    if (before.frames.length === 0 && !smooth) {
      // Nothing is stopped: a running recorder (and video) keeps going until a frame lands.
      if (before.recorder) {
        throw new ProofError('no_frames', 'The session has no frames yet; the recorder is still running', 'Wait until the picture changes, or capture one with `gif-proof snap --label "..."`, then finish again.')
      }
      throw noFrames()
    }
    await checkFfmpeg()
    // A bad name or copy path is refused before anything is stopped.
    const named = await target(o.out, now())
    // Stop the recorder first, so no frame lands while the GIF is built; then read the frames.
    await stopRecorder(before.id)
    const session = await readSession(before.id)
    if (!session) throw new ProofError('no_session', 'The session ended before it could be finished')
    if (session.frames.length === 0 && !smooth) throw noFrames()
    const video = session.video
    const proof = await build(session, video)
    // Only a finished proof lets the raw recording go; after a failure it stays for a retry.
    if (video) await dropVideo(video)
    await releaseOrcaTab(session)
    return proof

    async function build(session: Session, video: VideoRecording | null): Promise<Proof> {
      const sdir = sessionDir(session.id)
      const warnings: string[] = []
      const frames = [...session.frames].sort((a, b) => a.at - b.at || a.file.localeCompare(b.file))
      const real = opt.fps === null
      let size = { width: 0, height: 0 }
      if (!smooth) {
        const first = pngSize(await readFile(path.join(sdir, frames[0].file)).catch(() => new Uint8Array()))
        if (!first) throw new ProofError('encode_failed', `The first frame (${frames[0].file}) is missing or not a PNG`)
        size = outputSize(first, opt.maxWidth)
      }

      const cut = video ? await cutVideo(video, frames, sdir, opt.maxWidth) : null
      if (cut && !cut.ok) warnings.push(`Video was dropped, so the GIF is built from the stills: ${cut.reason}.`)
      if (cut?.ok) warnings.push(...cut.warnings)

      const createdAt = now()
      // Checked again: another finish may have taken the default name meanwhile.
      const { id, copy } = o.out ? named : await target(o.out, createdAt)
      const partial = path.join(dir, `.${id}.gif.partial`)
      const partialMp4 = path.join(dir, `.${id}.mp4.partial`)
      let durationMs: number
      let width: number
      let height: number
      let frameCount = frames.length
      let fps = opt.fps ?? 0
      if (smooth) {
        const r = await smoothGif(session, frames, sdir, partial, warnings)
        durationMs = r.durationMs
        width = r.width
        height = r.height
        frameCount = r.frameCount
        fps = SMOOTH_FPS
      } else if (cut?.ok) {
        await rename(cut.gif.path, partial)
        await rename(cut.mp4.path, partialMp4)
        durationMs = cut.gif.durationMs
        width = cut.gif.width
        height = cut.gif.height
        frameCount = cut.gif.frames ?? frames.length
        fps = cut.gif.fps
      } else {
        const r = await stillsGif(session, frames, sdir, size, real, partial, warnings)
        durationMs = r.durationMs
        const prepared = pngSize(await readFile(path.join(sdir, preparedName(1))).catch(() => new Uint8Array())) ?? size
        width = prepared.width
        height = prepared.height
      }

      const gif = path.join(dir, `${id}.gif`)
      const mp4 = path.join(dir, `${id}.mp4`)
      const mp4CopyOf = (gifCopy: string) => gifCopy.replace(/\.gif$/i, '.mp4')
      // An explicit name replaces an older proof of that name, its video and copies included.
      const old = await readJson<Sidecar>(path.join(dir, `${id}.json`))
      const oldCopy = inRoot(old?.copy)
      const oldMp4Copy = inRoot(old?.video?.copy)
      const mp4Copy = copy && cut?.ok ? mp4CopyOf(copy) : null
      if (oldCopy && oldCopy !== copy) await rm(oldCopy, { force: true })
      if (oldMp4Copy && oldMp4Copy !== mp4Copy) await rm(oldMp4Copy, { force: true })
      // Never overwrite an MP4 beside the copy that is not this proof's own.
      const mp4Blocked = !!mp4Copy && mp4Copy !== oldMp4Copy && (await exists(mp4Copy))
      if (mp4Blocked) warnings.push(`${toPosix(path.relative(root, mp4Copy))} already exists and is not this proof's, so the MP4 was not copied there; it is at ${toPosix(path.relative(root, mp4))}.`)
      await rename(partial, gif)
      if (cut?.ok) await rename(partialMp4, mp4)
      else await rm(mp4, { force: true })

      let embedPath = toPosix(path.relative(root, gif))
      let copyRel: string | null = null
      let videoCopyRel: string | null = null
      if (copy) {
        await mkdir(path.dirname(copy), { recursive: true })
        await copyFile(gif, copy)
        copyRel = toPosix(path.relative(root, copy))
        embedPath = copyRel
        if (mp4Copy && !mp4Blocked) {
          await copyFile(mp4, mp4Copy)
          videoCopyRel = toPosix(path.relative(root, mp4Copy))
        }
      }
      const sidecar: Sidecar = {
        version: 1,
        id,
        createdAt,
        embedPath,
        copy: copyRel,
        worktree: root,
        branch: session.branch,
        frameCount,
        fps,
        durationMs,
        width,
        height,
        labels: frames.map((f) => f.label).filter((l): l is string => !!l),
        sessionId: session.id,
        video: cut?.ok
          ? { file: `${id}.mp4`, copy: videoCopyRel, fps: cut.mp4.fps, durationMs: cut.mp4.durationMs, width: cut.mp4.width, height: cut.mp4.height }
          : null,
      }
      await writeJsonAtomic(path.join(dir, `${id}.json`), sidecar)

      // Cleanup never takes the GIF or sidecar with it. keepFrames keeps the captured frames.
      try {
        if ((await activeId()) === session.id) await rm(activeFile, { force: true })
        if (!o.keepFrames) await rm(sdir, { recursive: true, force: true })
        else {
          for (const name of await readdir(sdir)) {
            if (!/^frame-\d+\.png$/.test(name) && name !== 'session.json') await rm(path.join(sdir, name), { force: true, recursive: true })
          }
        }
      } catch {}
      const proof = await toProof(sidecar)
      if (!proof) throw new ProofError('encode_failed', `The GIF vanished after writing: ${gif}`)
      if (proof.bytes > GIF_WARN_BYTES && !warnings.some((w) => w.includes('10 MB'))) {
        warnings.push(
          `The GIF is ${(proof.bytes / 1024 / 1024).toFixed(1)} MB, over GitHub's 10 MB image limit. Finish with a smaller --max-width, a shorter --max-hold, or record less.`
        )
      }
      return warnings.length ? { ...proof, warnings } : proof
    }

    /**
     * The GIF from the smooth stream: resampled to SMOOTH_FPS, idle waits cut, each snap held
     * with its label. Written to `partial`.
     */
    async function smoothGif(session: Session, snaps: Frame[], sdir: string, partial: string, warnings: string[]) {
      const vp = session.smooth?.viewport ?? SMOOTH_VIEWPORT
      const { frames: raw, actions } = await readSmoothLogs(sdir)
      if (!raw.length && !snaps.length) {
        throw new ProofError('no_frames', 'The recording browser sent no frames', 'Drive the page with `gif-proof act ...` before finishing.')
      }
      // Stills join the stream as JPEGs of the stream's size: the concat demuxer needs one format.
      const holds: Hold[] = []
      for (const f of snaps) {
        const file = f.file.replace(/\.png$/, '.hold.jpg')
        const res = await run(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', f.file, '-vf', `scale=${vp.width}:${vp.height},format=yuvj420p`, '-q:v', '2', '-frames:v', '1', '-update', '1', file], { cwd: sdir, timeoutMs: 60_000 })
        if (res.code !== 0) throw new ProofError('encode_failed', `ffmpeg could not prepare ${f.file}: ${stderrTail(res.stderr) || `exit code ${res.code}`}`)
        holds.push({ t: f.at, file, label: f.label })
      }
      const plan = smoothPlan({ frames: raw, actions, holds, startedAt: session.startedAt, endedAt: now() })
      await writeFile(path.join(sdir, 'smooth.ffconcat'), smoothConcat(plan))
      const out = outputSize(vp, opt.maxWidth)
      const width = out.width - (out.width % 2)
      const height = out.height - (out.height % 2)
      const layout = captionLayout(width)
      const fonts: Awaited<ReturnType<typeof prepareDrawtextFont>>[] = []
      const encode = async (captions: boolean) => {
        const caps = captions && plan.labels.length ? [] as { file: string; from: number; to: number; fontOption?: string }[] : null
        if (caps) {
          for (const [i, l] of plan.labels.entries()) {
            const file = `smooth-label-${i + 1}.txt`
            const text = captionLeftText(null, l.text, width)
            await writeFile(path.join(sdir, file), text)
            const font = await prepareDrawtextFont(run, sdir, text)
            fonts.push(font)
            caps.push({ file, from: l.from, to: l.to, fontOption: font.option })
          }
        }
        const script = smoothFilter({ fps: SMOOTH_FPS, frameCount: Math.round(plan.totalMs / plan.tickMs), width, height, captions: caps, layout, barColor: BAR_COLOR, textColor: TEXT_COLOR, boxes: boxFilters(session.annotations ?? []) })
        await writeFile(path.join(sdir, 'smooth.filter'), script)
        const res = await run(ffmpegBin, smoothGifArgs({ list: 'smooth.ffconcat', script: 'smooth.filter', output: partial }), { cwd: sdir, timeoutMs: 600_000 })
        return { res, bar: caps ? layout.bar : 0 }
      }
      try {
        let r = await encode(true)
        if (r.res.code !== 0 && /drawtext/i.test(r.res.stderr) && /(no such filter|not found|unknown filter)/i.test(r.res.stderr)) {
          warnings.push(drawtextHint())
          r = await encode(false)
        }
        if (r.res.code !== 0) throw new ProofError('encode_failed', `ffmpeg could not build the GIF: ${stderrTail(r.res.stderr) || `exit code ${r.res.code}`}`)
        return { durationMs: plan.totalMs, width, height: height + r.bar, frameCount: Math.round(plan.totalMs / plan.tickMs) }
      } finally {
        for (const f of fonts) await f.cleanup?.()
      }
    }

    /** The GIF from the still frames, written to `partial`, as before video existed. */
    async function stillsGif(
      session: Session,
      frames: Frame[],
      sdir: string,
      size: { width: number; height: number },
      real: boolean,
      partial: string,
      warnings: string[]
    ): Promise<{ durationMs: number }> {
      // Prepare every frame: one size, scaled to maxWidth, caption bar drawn. Real timing keeps
      // a label up until the next one; fixed rate numbers its frames as before.
      const sticky = stickyLabels(frames)
      let captions = true
      const prepare = async (f: Frame, i: number): Promise<RunResult> => {
        const left = captionLeftText(real ? null : i + 1, real ? sticky[i] : f.label, size.width)
        const base = `cap-${String(i + 1).padStart(3, '0')}`
        const leftFile = left ? `${base}-left.txt` : null
        const rightFile = `${base}-right.txt`
        let font: Awaited<ReturnType<typeof prepareDrawtextFont>> | undefined
        try {
          if (captions) {
            if (leftFile) {
              await writeFile(path.join(sdir, leftFile), left)
              font = await prepareDrawtextFont(run, sdir, left)
            }
            await writeFile(path.join(sdir, rightFile), clockText(f.at))
          }
          const args = prepareArgs({ input: f.file, output: preparedName(i + 1), ...size, caption: captions ? { leftFile, rightFile, leftFontOption: font?.option } : null })
          return await run(ffmpegBin, args, { cwd: sdir, timeoutMs: 60_000 })
        } finally {
          await font?.cleanup?.()
          if (leftFile) await rm(path.join(sdir, leftFile), { force: true })
          await rm(path.join(sdir, rightFile), { force: true })
        }
      }
      const failed = (res: RunResult, i: number) =>
        new ProofError('encode_failed', `ffmpeg could not prepare ${frames[i].file}: ${stderrTail(res.stderr) || `exit code ${res.code}`}`)
      // The first frame tells whether this ffmpeg can draw text at all.
      let r0 = await prepare(frames[0], 0)
      if (r0.code !== 0 && /drawtext/i.test(r0.stderr) && /(no such filter|not found|unknown filter)/i.test(r0.stderr)) {
        captions = false
        warnings.push(drawtextHint())
        r0 = await prepare(frames[0], 0)
      }
      if (r0.code !== 0) throw failed(r0, 0)
      const rest = await pool(frames.slice(1), 4, async (f, i) => {
        try {
          return await prepare(f, i + 1)
        } catch (err) {
          // Let all concurrent preparers reach their cleanup before a failure can be retried.
          return { code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }
        }
      })
      rest.forEach((r, i) => {
        if (r.code !== 0) throw failed(r, i + 1)
      })

      const palette = 'palette.png'
      let durationMs: number
      let p1: RunResult
      let p2: () => Promise<RunResult>
      if (!real) {
        const fps = opt.fps as number
        durationMs = Math.round(((frames.length - 1) * 1000) / fps + finalDelayCs(fps) * 10)
        p1 = await run(ffmpegBin, paletteArgs({ fps, palette }), { cwd: sdir, timeoutMs: 300_000 })
        p2 = () => run(ffmpegBin, gifArgs({ fps, palette, output: partial }), { cwd: sdir, timeoutMs: 300_000 })
      } else {
        const durations = frameDurations(frames, opt.maxHoldMs)
        const { starts, total } = frameStarts(durations)
        durationMs = total
        const ats = frames.map((f) => f.at)
        // Sessions stored before the poll filtered stale events: drop those from before the start.
        const pointer = session.pointer.filter((e) => e.at >= session.startedAt)
        const drawCursor =
          opt.cursor && frames.every((f) => f.source === 'browser') && pointer.some((e) => e.kind === 'click' || e.kind === 'input')
        const acquired = frames.map(f => f.timing === 'acquisition')
        const plan = drawCursor ? cursorPlan(pointer, (t) => eventGifTime(t, ats, durations, starts, acquired), { ...size, total }) : null
        const list = entries(durations, plan ? motionIntervals(plan) : [])
        await writeFile(path.join(sdir, 'timeline.ffconcat'), concatList(list, (i) => preparedName(i + 1)))
        const overlays: string[] = []
        let body: string | null = null
        if (plan) {
          const cursor = cursorSprite(cursorHeight(size.width))
          const rings = ringSprites(size.width)
          await writeFile(path.join(sdir, 'cursor.png'), cursor.png)
          overlays.push('cursor.png')
          for (let k = 0; k < rings.pngs.length; k++) {
            await writeFile(path.join(sdir, `ring-${k}.png`), rings.pngs[k])
            overlays.push(`ring-${k}.png`)
          }
          body = overlayScript(plan, { cursorTip: cursor.tip, ringCenter: rings.center })
        }
        const paletteInput = 1 + overlays.length
        const scripts = body ? { palette: 'palette.filter', gif: 'gif.filter' } : null
        if (scripts) {
          await writeFile(path.join(sdir, scripts.palette), realScript(body, 'palette', paletteInput))
          await writeFile(path.join(sdir, scripts.gif), realScript(body, 'gif', paletteInput))
        }
        const lastCs = list[list.length - 1].duration / 10
        const input = { list: 'timeline.ffconcat', overlays }
        p1 = await run(ffmpegBin, realPaletteArgs({ ...input, script: scripts?.palette ?? null, palette }), { cwd: sdir, timeoutMs: 300_000 })
        p2 = () => run(ffmpegBin, realGifArgs({ ...input, script: scripts?.gif ?? null, palette, output: partial, finalDelayCs: lastCs }), { cwd: sdir, timeoutMs: 300_000 })
      }
      if (p1.code !== 0) throw new ProofError('encode_failed', `ffmpeg palette pass failed: ${stderrTail(p1.stderr) || `exit code ${p1.code}`}`)
      const r2 = await p2()
      if (r2.code !== 0 || !(await exists(partial))) {
        await rm(partial, { force: true })
        throw new ProofError('encode_failed', `ffmpeg GIF pass failed: ${stderrTail(r2.stderr) || `exit code ${r2.code}`}`)
      }
      return { durationMs }
    }
  }

  async function cancel(): Promise<void> {
    const id = await activeId()
    const s = id ? await readSession(id) : null
    await stopRecorder(id)
    await killVideo(id)
    await releaseOrcaTab(s)
    await dropActive(id)
  }

  async function remove(id: string): Promise<void> {
    if (typeof id !== 'string' || !NAME_RE.test(id.replace(/\.gif$/i, ''))) throw new ProofError('invalid', `Bad proof id: ${id}`)
    const pid = id.replace(/\.gif$/i, '')
    const gif = path.join(dir, `${pid}.gif`)
    const side = path.join(dir, `${pid}.json`)
    const s = await readJson<Sidecar>(side)
    if (!s && !(await exists(gif))) throw new ProofError('not_found', `No proof named ${pid}`, 'See `gif-proof list`.')
    // Only inside the worktree: an old or hand-edited sidecar cannot delete anything else.
    for (const c of [inRoot(s?.copy), inRoot(s?.video?.copy)]) if (c) await rm(c, { force: true })
    await rm(path.join(dir, `${pid}.mp4`), { force: true })
    await rm(gif, { force: true })
    await rm(side, { force: true })
  }

  return { root, dir, preflight, start, snap, autoSnap, pollPointer, stopVideo, smoothReady, act, finish, cancel, active, list, remove }
}
