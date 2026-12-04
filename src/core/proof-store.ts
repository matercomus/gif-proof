// The proof store: recording sessions, frames and finished GIF proofs of one worktree.
// The file system under `<root>/.orca/gif-proofs/` is the only state; every method re-reads
// it, so the CLI and the worker never disagree. `run` is the one seam (real or fake).

import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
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
  Recorder,
  AutoSnapResult,
  Run,
  RunResult,
  Session,
  SnapOptions,
  SnapResult,
  StartOptions,
} from './types.ts'
import {
  captionArgs,
  captionLeftText,
  clockText,
  drawtextHint,
  frameName,
  gifArgs,
  installHint,
  normalizeArgs,
  paletteArgs,
  pngSize,
  SIG_HEIGHT,
  SIG_WIDTH,
  signatureArgs,
  stderrTail,
  visiblyChanged,
} from './ffmpeg.ts'
import { captureBrowser, captureFile, captureWindow, type CaptureEnv, type CaptureOutcome } from './capture.ts'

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

function defaultOrcaBin(): string {
  return process.env.ORCA_CLI_COMMAND || 'orca'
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
  width: number
  height: number
  labels: string[]
  sessionId: string
}

const toPosix = (p: string) => p.split(path.sep).join('/')

// ---------------------------------------------------------------- recorder process

/** The CLI shim the default recorder runs. */
export const BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'orca-gif-proof')

/** Spawns `orca-gif-proof record` detached, so it outlives the CLI call and the Orca worker. */
export function defaultSpawnRecorder(session: Session, root: string): number {
  const child = spawn(process.execPath, [BIN_PATH, 'record', '--session', session.id, '--root', root], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  })
  child.unref()
  if (!child.pid) throw new Error('the recorder process did not start')
  return child.pid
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
export async function defaultStopProcess(pid: number, isAlive: (pid: number) => boolean = defaultIsAlive, graceMs = 5000): Promise<void> {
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
  signal('SIGTERM')
  if (await waitGone(graceMs)) return
  signal('SIGKILL')
  await waitGone(1000)
}

/** The recorder notes why it stopped on its own, for `status` and the panel. */
export async function markRecorderStopped(dir: string, sessionId: string, reason: string, at: number): Promise<void> {
  const sdir = path.join(dir, sessionId)
  const file = path.join(sdir, 'session.json')
  if (!(await exists(sdir))) return
  await withLock(sdir, async () => {
    const s = await readJson<Session>(file)
    if (!s) return
    s.recorder = null
    s.recorderStopped = { reason, at }
    await writeJsonAtomic(file, s)
  })
}

// ---------------------------------------------------------------- the store

export function createProofStore(opts: ProofStoreOptions): ProofStore {
  const root = path.resolve(opts.root)
  const dir = path.join(root, '.orca', 'gif-proofs')
  const run = opts.run ?? realRun
  const now = opts.now ?? Date.now
  const ffmpegBin = opts.ffmpegBin ?? (process.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg')
  const orcaBin = opts.orcaBin ?? defaultOrcaBin()
  const gitBin = opts.gitBin ?? 'git'
  const pluginKey = opts.pluginKey ?? 'local.agent-gif-proof'
  const isAlive = opts.isAlive ?? defaultIsAlive
  const stopProcess = opts.stopProcess ?? ((pid: number) => defaultStopProcess(pid, isAlive))
  const spawnRecorder = opts.spawnRecorder ?? ((session: Session) => defaultSpawnRecorder(session, root))
  const activeFile = path.join(dir, 'active.json')
  const sessionDir = (id: string) => path.join(dir, id)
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
    return { ...s, frames: s.frames.map((f) => ({ ...f, auto: f.auto === true })), recorder: s.recorder ?? null }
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

  /** Stops a session's recorder, when one runs, and waits for it to exit. */
  async function stopRecorder(id: string | null): Promise<void> {
    if (!id) return
    const s = await readSession(id)
    const pid = s?.recorder?.pid
    if (pid && pid > 0 && pid !== process.pid && isAlive(pid)) await stopProcess(pid)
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
    const intervalMs = o.intervalMs ?? 1000
    const source = o.source ?? 'auto'
    const maxFrames = o.maxFrames ?? 120
    const maxSeconds = o.maxSeconds ?? 600
    if (!Number.isFinite(intervalMs) || intervalMs < 250) throw new ProofError('invalid', `The interval must be at least 250 ms, got ${intervalMs}`)
    if (!['auto', 'browser', 'window'].includes(source)) throw new ProofError('invalid', `The recorder source must be auto, browser or window, got ${source}`)
    if (!Number.isInteger(maxFrames) || maxFrames < 1) throw new ProofError('invalid', `maxFrames must be a whole number above 0, got ${maxFrames}`)
    if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) throw new ProofError('invalid', `maxSeconds must be above 0, got ${maxSeconds}`)
    return { intervalMs, source, maxFrames, maxSeconds }
  }

  async function start(o: StartOptions = {}): Promise<Session> {
    const settings = o.auto ? recorderSettings(o) : null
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
    await stopRecorder(oldId)
    await dropActive(oldId)
    const startedAt = now()
    const session: Session = {
      id: `${stamp(startedAt)}-${randomBytes(3).toString('hex')}`,
      startedAt,
      worktree: root,
      branch: await branch(),
      frames: [],
      recorder: null,
    }
    await mkdir(sessionDir(session.id))
    await writeJsonAtomic(sessionFile(session.id), session)
    await writeJsonAtomic(activeFile, { sessionId: session.id })
    if (!settings) return session
    // The settings go in first (pid 0), so the recorder can read them as soon as it runs.
    session.recorder = { pid: 0, startedAt, ...settings }
    await writeJsonAtomic(sessionFile(session.id), session)
    let pid: number
    try {
      pid = spawnRecorder(session, settings)
    } catch (err) {
      await dropActive(session.id)
      throw new ProofError('invalid', `Could not start the recorder: ${(err as Error).message}`)
    }
    const updated = await updateSession(session.id, (s) => {
      s.recorder = { pid, startedAt, ...settings }
    })
    return live(updated ?? session)
  }

  async function ffmpegMissing(): Promise<boolean> {
    const res = await run(ffmpegBin, ['-version'], { timeoutMs: 15_000 })
    return res.code === 127
  }

  async function preflight(): Promise<Preflight> {
    const [ver, filters, orca] = await Promise.all([
      run(ffmpegBin, ['-version'], { timeoutMs: 15_000 }),
      run(ffmpegBin, ['-hide_banner', '-filters'], { timeoutMs: 15_000 }),
      run(orcaBin, ['status', '--json'], { timeoutMs: 15_000 }),
    ])
    const ok = ver.code === 0
    const version = ok ? (/ffmpeg version (\S+)/.exec(ver.stdout)?.[1] ?? ver.stdout.split('\n')[0].trim()) || null : null
    const drawtext = ok && filters.code === 0 && /^\s*\S+\s+drawtext\s/m.test(filters.stdout)
    let orcaOk = false
    try {
      orcaOk = orca.code === 0 && JSON.parse(orca.stdout).ok === true
    } catch {}
    return { ffmpeg: { ok, version, drawtext, hint: ok ? null : installHint() }, orca: { ok: orcaOk } }
  }

  /** Captures into `dest` from one concrete source. */
  async function captureFrom(source: Exclude<CaptureSource, 'auto'>, dest: string, file: string | undefined): Promise<CaptureOutcome> {
    const env: CaptureEnv = { run, root, orcaBin, ffmpegBin, pluginKey }
    try {
      if (source === 'browser') return await captureBrowser(env, dest)
      if (source === 'window') return await captureWindow(env, dest)
      return await captureFile(env, file as string, dest)
    } catch (err) {
      return { ok: false, reason: (err as Error).message }
    }
  }

  /** Captures into `dest`; `auto` tries the browser, then the window. Throws on failure. */
  async function captureAny(source: CaptureSource, dest: string, file: string | undefined): Promise<Exclude<CaptureSource, 'auto'>> {
    if (source === 'auto') {
      const b = await captureFrom('browser', dest, undefined)
      if (b.ok) return 'browser'
      const w = await captureFrom('window', dest, undefined)
      if (w.ok) return 'window'
      throw new ProofError('capture_failed', `No frame captured. Browser: ${b.reason}. Window: ${w.reason}.`, 'Save a screenshot yourself and pass it with --file <image>.')
    }
    const r = await captureFrom(source, dest, file)
    if (!r.ok) {
      if (r.code === 'ffmpeg_missing') throw new ProofError('ffmpeg_missing', r.reason, installHint())
      throw new ProofError('capture_failed', `No frame captured from ${source}: ${r.reason}`, 'Save a screenshot yourself and pass it with --file <image>.')
    }
    return source
  }

  /** Draws the caption bar into `out`; null when done, else a warning. */
  async function caption(sdir: string, raw: string, out: string, step: number, label: string | null, at: number): Promise<string | null> {
    const size = pngSize(await readFile(path.join(sdir, raw)))
    if (!size) return 'The frame is not a readable PNG, so it has no caption.'
    const base = raw.replace(/\.png$/, '')
    const leftFile = `${base}-left.txt`
    const rightFile = `${base}-right.txt`
    await writeFile(path.join(sdir, leftFile), captionLeftText(step, label, size.width))
    await writeFile(path.join(sdir, rightFile), clockText(at))
    try {
      const res = await run(ffmpegBin, captionArgs({ input: raw, output: out, leftFile, rightFile, width: size.width }), { cwd: sdir, timeoutMs: 60_000 })
      if (res.code === 0 && (await exists(path.join(sdir, out)))) return null
      if (res.code === 127) return `ffmpeg was not found, so the frame has no caption. ${installHint()}`
      if (/drawtext/i.test(res.stderr) && /(no such filter|not found|unknown filter)/i.test(res.stderr)) return drawtextHint()
      return `The caption could not be drawn, so the frame has none: ${stderrTail(res.stderr) || `exit code ${res.code}`}`
    } finally {
      await rm(path.join(sdir, leftFile), { force: true })
      await rm(path.join(sdir, rightFile), { force: true })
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
    const res = await run(orcaBin, ['tab', 'current', '--worktree', `path:${root}`, '--json'], { cwd: root, timeoutMs: 10_000 })
    try {
      const tab = JSON.parse(res.stdout)?.result?.tab
      if (tab && typeof tab.url === 'string') return { url: tab.url, title: typeof tab.title === 'string' ? tab.title : '' }
    } catch {}
    return null
  }

  /**
   * Turns the captured `tmp` (inside the session folder) into the next numbered frame: reserves
   * the number, captions it, records it in session.json and remembers its signature.
   */
  async function keep(
    sid: string,
    tmp: string,
    k: { label: string | null; source: Exclude<CaptureSource, 'auto'>; caption: boolean; auto: boolean; sig: Uint8Array | null; page: { url: string; title: string } | null }
  ): Promise<{ session: Session; frame: Frame; warnings: string[] }> {
    const sdir = sessionDir(sid)
    const warnings: string[] = []
    // Reserve the next number: the highest frame recorded or on disk, plus one.
    const n = await withLock(sdir, async () => {
      const s = await readSession(sid)
      const names = await readdir(sdir).catch(() => [] as string[])
      const nums = [...(s?.frames ?? []).map((f) => f.file), ...names]
        .map((f) => /^(?:frame|raw)-(\d+)\.png$/.exec(f)?.[1])
        .filter((x): x is string => !!x)
        .map(Number)
      const next = Math.max(0, ...nums) + 1
      await rename(path.join(sdir, tmp), path.join(sdir, `raw-${String(next).padStart(3, '0')}.png`))
      return next
    })
    const raw = `raw-${String(n).padStart(3, '0')}.png`
    const out = frameName(n)
    const rawPath = path.join(sdir, raw)
    try {
      const at = now()
      let captioned = false
      if (k.caption) {
        const warning = await caption(sdir, raw, out, n, k.label, at)
        if (warning) warnings.push(warning)
        else captioned = true
      }
      if (captioned) await rm(rawPath, { force: true })
      else await rename(rawPath, path.join(sdir, out))

      const frame: Frame = { file: out, label: k.label, at, source: k.source, captioned, auto: k.auto }
      const updated = await updateSession(sid, (s) => {
        s.frames = [...s.frames.filter((f) => f.file !== out), frame].sort((a, b) => a.file.localeCompare(b.file))
      })
      if (!updated) {
        await rm(path.join(sdir, out), { force: true })
        throw new ProofError('no_session', 'The session ended while the frame was captured')
      }
      if (k.sig) await writeFile(lastSigFile(sdir), k.sig).catch(() => {})
      if (k.page) await writeJsonAtomic(lastPageFile(sdir), k.page).catch(() => {})
      return { session: live(updated), frame, warnings }
    } catch (err) {
      await rm(rawPath, { force: true })
      throw err
    }
  }

  const tickName = () => `tick-${randomBytes(4).toString('hex')}.png`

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
      if (!o.autoStart) throw new ProofError('no_session', 'No session is recording', 'Start one with `orca-gif-proof start`.')
      session = await start()
    }
    const sid = session.id
    const sdir = sessionDir(sid)
    const tmp = tickName()
    try {
      const used = await captureAny(source, path.join(sdir, tmp), file)
      // Remember what this frame looks like, so the recorder does not take it again.
      const sig = session.recorder ? await signature(sdir, tmp) : null
      const page = session.recorder && used === 'browser' ? await currentPage() : null
      return await keep(sid, tmp, { label, source: used, caption: o.caption !== false, auto: false, sig, page })
    } finally {
      await rm(path.join(sdir, tmp), { force: true })
    }
  }

  async function autoSnap(o: { source?: CaptureSource } = {}): Promise<AutoSnapResult> {
    const id = await activeId()
    const stored = id ? await readSession(id) : null
    if (!id || !stored) throw new ProofError('no_session', 'No session is recording', 'Start one with `orca-gif-proof start`.')
    const source = o.source ?? stored.recorder?.source ?? 'auto'
    if (source === 'file') throw new ProofError('invalid', 'The recorder cannot capture from a file')
    const sdir = sessionDir(id)
    const tmp = tickName()
    try {
      const used = await captureAny(source, path.join(sdir, tmp), undefined)
      const sig = await signature(sdir, tmp)
      const last = await readFile(lastSigFile(sdir)).catch(() => null)
      if (sig && !changed(last, sig)) return { session: live(stored), frame: null, warnings: [] }
      let label: string | null = null
      let page: { url: string; title: string } | null = null
      if (used === 'browser') {
        page = await currentPage()
        const prev = await readJson<{ url?: string; title?: string }>(lastPageFile(sdir))
        if (page && (!prev || prev.url !== page.url || prev.title !== page.title)) {
          label = page.title.replace(/\s+/g, ' ').trim().slice(0, 200) || null
        }
      }
      return await keep(id, tmp, { label, source: used, caption: true, auto: true, sig, page })
    } finally {
      await rm(path.join(sdir, tmp), { force: true })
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
      embedPath: s.embedPath,
      createdAt: s.createdAt,
      worktree: root,
      worktreeName: path.basename(root),
      branch: s.branch ?? null,
      frameCount: s.frameCount,
      fps: s.fps,
      width: s.width,
      height: s.height,
      bytes: st.size,
      labels: Array.isArray(s.labels) ? s.labels : [],
      sessionId: s.sessionId,
    }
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
    return { id, copy: hasFolder ? path.resolve(root, withExt) : null }
  }

  async function finish(o: FinishOptions = {}): Promise<Proof> {
    const fps = o.fps ?? 2
    if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 0.1 || fps > 30) {
      throw new ProofError('invalid', `fps must be between 0.1 and 30, got ${fps}`)
    }
    const noFrames = () => new ProofError('no_frames', 'The session has no frames yet', 'Capture at least one with `orca-gif-proof snap --label "..."`.')
    const before = await active()
    if (!before) throw new ProofError('no_session', 'No session is recording', 'Start one with `orca-gif-proof start`, then snap frames.')
    if (before.frames.length === 0 && !before.recorder) throw noFrames()
    if (await ffmpegMissing()) throw new ProofError('ffmpeg_missing', `ffmpeg (${ffmpegBin}) was not found`, installHint())
    // Stop the recorder first, so no frame lands while the GIF is built; then read the frames.
    await stopRecorder(before.id)
    const session = await readSession(before.id)
    if (!session) throw new ProofError('no_session', 'The session ended before it could be finished')
    if (session.frames.length === 0) throw noFrames()

    const sdir = sessionDir(session.id)
    const frames = [...session.frames].sort((a, b) => a.file.localeCompare(b.file))
    // The pattern input needs frame-001 … frame-NNN with no gaps; renumber if a frame was lost.
    for (let i = 0; i < frames.length; i++) {
      const want = frameName(i + 1)
      if (frames[i].file !== want) {
        await rename(path.join(sdir, frames[i].file), path.join(sdir, want))
        frames[i] = { ...frames[i], file: want }
      }
    }
    const first = pngSize(await readFile(path.join(sdir, frames[0].file)).catch(() => new Uint8Array()))
    if (!first) throw new ProofError('encode_failed', `The first frame (${frames[0].file}) is missing or not a PNG`)
    const { width, height } = first
    for (const f of frames.slice(1)) {
      const size = pngSize(await readFile(path.join(sdir, f.file)).catch(() => new Uint8Array()))
      if (size && size.width === width && size.height === height) continue
      const tmp = `norm-${f.file}`
      const res = await run(ffmpegBin, normalizeArgs({ input: f.file, output: tmp, width, height }), { cwd: sdir, timeoutMs: 60_000 })
      if (res.code !== 0) throw new ProofError('encode_failed', `ffmpeg could not resize ${f.file}: ${stderrTail(res.stderr) || `exit code ${res.code}`}`)
      await rename(path.join(sdir, tmp), path.join(sdir, f.file))
    }

    const createdAt = now()
    const { id, copy } = await target(o.out, createdAt)
    const palette = 'palette.png'
    const p1 = await run(ffmpegBin, paletteArgs({ fps, palette }), { cwd: sdir, timeoutMs: 300_000 })
    if (p1.code !== 0) throw new ProofError('encode_failed', `ffmpeg palette pass failed: ${stderrTail(p1.stderr) || `exit code ${p1.code}`}`)
    const partial = path.join(dir, `.${id}.gif.partial`)
    const p2 = await run(ffmpegBin, gifArgs({ fps, palette, output: partial }), { cwd: sdir, timeoutMs: 300_000 })
    if (p2.code !== 0 || !(await exists(partial))) {
      await rm(partial, { force: true })
      throw new ProofError('encode_failed', `ffmpeg GIF pass failed: ${stderrTail(p2.stderr) || `exit code ${p2.code}`}`)
    }
    const gif = path.join(dir, `${id}.gif`)
    // An explicit name replaces an older proof of that name.
    const old = await readJson<Sidecar>(path.join(dir, `${id}.json`))
    if (old?.copy && path.resolve(root, old.copy) !== copy) await rm(path.resolve(root, old.copy), { force: true })
    await rename(partial, gif)

    let embedPath = toPosix(path.relative(root, gif))
    let copyRel: string | null = null
    if (copy) {
      await mkdir(path.dirname(copy), { recursive: true })
      await copyFile(gif, copy)
      copyRel = toPosix(path.relative(root, copy))
      embedPath = copyRel
    }
    const sidecar: Sidecar = {
      version: 1,
      id,
      createdAt,
      embedPath,
      copy: copyRel,
      worktree: root,
      branch: session.branch,
      frameCount: frames.length,
      fps,
      width,
      height,
      labels: frames.map((f) => f.label).filter((l): l is string => !!l),
      sessionId: session.id,
    }
    await writeJsonAtomic(path.join(dir, `${id}.json`), sidecar)

    // Cleanup never takes the GIF or sidecar with it.
    try {
      if ((await activeId()) === session.id) await rm(activeFile, { force: true })
      if (!o.keepFrames) await rm(sdir, { recursive: true, force: true })
      else await rm(path.join(sdir, palette), { force: true })
    } catch {}
    const proof = await toProof(sidecar)
    if (!proof) throw new ProofError('encode_failed', `The GIF vanished after writing: ${gif}`)
    return proof
  }

  async function cancel(): Promise<void> {
    const id = await activeId()
    await stopRecorder(id)
    await dropActive(id)
  }

  async function remove(id: string): Promise<void> {
    if (typeof id !== 'string' || !NAME_RE.test(id.replace(/\.gif$/i, ''))) throw new ProofError('invalid', `Bad proof id: ${id}`)
    const pid = id.replace(/\.gif$/i, '')
    const gif = path.join(dir, `${pid}.gif`)
    const side = path.join(dir, `${pid}.json`)
    const s = await readJson<Sidecar>(side)
    if (!s && !(await exists(gif))) throw new ProofError('not_found', `No proof named ${pid}`, 'See `orca-gif-proof list`.')
    if (s?.copy) await rm(path.resolve(root, s.copy), { force: true })
    await rm(gif, { force: true })
    await rm(side, { force: true })
  }

  return { root, dir, preflight, start, snap, autoSnap, finish, cancel, active, list, remove }
}
