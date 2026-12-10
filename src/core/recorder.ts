// The recorder loop: what `gif-proof record` runs in its detached process. It starts a
// capture (`autoSnap`) every `intervalMs`, measured from the start of each tick, with at most
// `overlap` captures in flight; the store decides keep-or-drop in acquisition response order.
// Beside it, about twice a second, it drains the page's pointer events (browser captures
// only). It stops at the first of: its session ended, a limit, a signal, or repeated
// failures; it waits for captures in flight before it exits, so it never leaves a
// half-written frame.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AutoSnapResult, CaptureSource, ProofStore, RecorderStopCode, Session } from './types.ts'
import { markRecorderStopped } from './proof-store.ts'

export type RecordSettings = { intervalMs: number; source: CaptureSource; maxFrames: number; maxSeconds: number }

/**
 * Captures in flight at once. Measured on a page that changes all the time, 30 s each, 250 ms
 * interval: overlap 3 kept 68 frames, worst gap 0.68 s, no stall; 2 kept 28 (worst gap 3.6 s);
 * 1 kept 17 (worst gap 2.5 s). A kept capture takes 1.3 to 2 s, so fewer in flight fall behind.
 */
export const DEFAULT_OVERLAP = 3
/** How often the pointer is read from the page. */
export const POINTER_EVERY_MS = 500

export type RecordLoopOptions = {
  store: Pick<ProofStore, 'dir' | 'autoSnap'> & { pollPointer?: (sessionId: string) => Promise<number>; stopVideo?: (sessionId: string) => Promise<void> }
  sessionId: string
  settings: RecordSettings
  now?: () => number
  /** Waits `ms`, or less when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Aborted on SIGTERM or SIGINT. */
  signal?: AbortSignal
  /** One capture; default `store.autoSnap({ source })`. */
  tick?: () => Promise<AutoSnapResult>
  /** One pointer drain; default `store.pollPointer(sessionId)`; null turns pointer reading off. Never awaited by captures. */
  pointer?: (() => Promise<unknown>) | null
  /** Captures in flight at once. Default DEFAULT_OVERLAP. */
  overlap?: number
  /** Consecutive failed ticks before the recorder gives up. Default 5. */
  maxFailures?: number
}

export type RecordExit = {
  reason: 'session_ended' | RecorderStopCode
  /** Ticks that ran, and frames they kept. */
  ticks: number
  kept: number
  /** The last capture error, for `capture_failed`; for logs, not for users. */
  detail?: string
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || ms <= 0) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

/** The plain sentence `status` and the panel show for each way the recorder stops itself. */
export function stopReason(code: RecorderStopCode, s: RecordSettings): string {
  if (code === 'max_frames') return `It reached its limit of ${s.maxFrames} frames.`
  if (code === 'max_seconds') return `It reached its time limit of ${s.maxSeconds} seconds.`
  if (code === 'capture_failed') return 'Screenshots kept failing, so it stopped. Check that the browser tab or Orca window is open.'
  return 'It was stopped.'
}

export async function recordLoop(o: RecordLoopOptions): Promise<RecordExit> {
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? abortableSleep
  const signal = o.signal ?? new AbortController().signal
  const source = o.settings.source
  const tick = o.tick ?? (() => o.store.autoSnap({ source }))
  const overlap = Math.max(1, o.overlap ?? DEFAULT_OVERLAP)
  const maxFailures = o.maxFailures ?? 5
  const dir = o.store.dir
  const sdir = path.join(dir, o.sessionId)
  const started = now()
  let ticks = 0
  let kept = 0
  let failures = 0
  let lastError = ''
  let refusal: string | null = null
  let ended = false
  let failedOut = false
  let sessionGone = false
  // Pointer data only makes sense for the browser; `auto` waits until a browser frame is seen.
  let browserSeen = source === 'browser'
  const inFlight = new Set<Promise<void>>()

  const launch = () => {
    ticks++
    const p: Promise<void> = tick().then(
      (r) => {
        if (r.frame) kept++
        if (r.frame?.source === 'browser') browserSeen = true
        failures = 0
      },
      (err) => {
        if ((err as { code?: string }).code === 'no_session') {
          sessionGone = true
          return
        }
        failures++
        lastError = (err as Error)?.message ?? String(err)
        // A browser-profile refusal: the tab is in the person's own profile, or unchecked.
        refusal = (err as { code?: string }).code === 'invalid' && /^Refusing to record/.test(lastError) ? lastError : null
        if (failures >= maxFailures) failedOut = true
      }
    ).finally(() => inFlight.delete(p))
    inFlight.add(p)
  }

  // The pointer loop: one drain at a time, every POINTER_EVERY_MS, never in a capture's way.
  const pointer = o.pointer !== undefined ? o.pointer : (o.store.pollPointer ? () => o.store.pollPointer!(o.sessionId) : null)
  const pointerLoop = (async () => {
    if (!pointer || source === 'window' || source === 'file') return
    while (!ended && !signal.aborted) {
      const t = now()
      if (browserSeen) await Promise.resolve(pointer()).catch(() => {})
      if (ended || signal.aborted) break
      await sleep(Math.max(0, POINTER_EVERY_MS - (now() - t)), signal)
      // Yield to the event loop, so an instant sleep (tests) cannot starve the capture loop's I/O.
      await new Promise((r) => setImmediate(r))
    }
  })()

  const end = async (reason: RecordExit['reason'], detail?: string): Promise<RecordExit> => {
    ended = true
    await Promise.all([...inFlight])
    await pointerLoop.catch(() => {})
    if (reason !== 'session_ended') {
      const why = reason === 'capture_failed' && refusal ? refusal : stopReason(reason, o.settings)
      await markRecorderStopped(dir, o.sessionId, reason, why, now()).catch(() => {})
    }
    // Stopped by itself: end the screen recording too (it saves on SIGTERM), so it does not run
    // on for up to maxSeconds. `stopped` is finish, cancel or start --force, which handle video.
    if (reason === 'max_frames' || reason === 'max_seconds' || reason === 'capture_failed') {
      await Promise.resolve(o.store.stopVideo?.(o.sessionId)).catch(() => {})
    }
    return { reason, ticks, kept, ...(detail ? { detail } : {}) }
  }

  for (;;) {
    if (signal.aborted) return end('stopped')
    if (sessionGone) return end('session_ended')
    if (failedOut) return end('capture_failed', lastError)
    if (inFlight.size >= overlap) {
      // Full: wait for a capture to come back, then check again and start the next one at once.
      await Promise.race([...inFlight])
      continue
    }
    const active = await readJson<{ sessionId?: string }>(path.join(dir, 'active.json'))
    if (active?.sessionId !== o.sessionId) return end('session_ended')
    if (!(await stat(sdir).then((s) => s.isDirectory(), () => false))) return end('session_ended')
    const session = await readJson<Session>(path.join(sdir, 'session.json'))
    if (!session) return end('session_ended')
    if (session.frames.length >= o.settings.maxFrames) return end('max_frames')
    if (now() - started >= o.settings.maxSeconds * 1000) return end('max_seconds')

    const tickStart = now()
    launch()
    await sleep(Math.max(0, o.settings.intervalMs - (now() - tickStart)), signal)
  }
}
