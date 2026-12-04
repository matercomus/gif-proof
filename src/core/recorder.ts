// The recorder loop: what `orca-gif-proof record` runs in its detached process. It calls
// `autoSnap` every `intervalMs` (measured from the start of each tick; ticks never overlap)
// and stops at the first of: its session ended, a limit, a signal, or repeated failures.
// It only checks for a stop between ticks, so it never leaves a half-written frame.

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AutoSnapResult, CaptureSource, ProofStore, Session } from './types.ts'
import { markRecorderStopped } from './proof-store.ts'

export type RecordSettings = { intervalMs: number; source: CaptureSource; maxFrames: number; maxSeconds: number }

export type RecordLoopOptions = {
  store: Pick<ProofStore, 'dir' | 'autoSnap'>
  sessionId: string
  settings: RecordSettings
  now?: () => number
  /** Waits `ms`, or less when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Aborted on SIGTERM or SIGINT. */
  signal?: AbortSignal
  /** One capture; default `store.autoSnap({ source })`. */
  tick?: () => Promise<AutoSnapResult>
  /** Consecutive failed ticks before the recorder gives up. Default 5. */
  maxFailures?: number
}

export type RecordExit = {
  reason: 'session_ended' | 'max_frames' | 'max_seconds' | 'stopped' | 'capture_failed'
  /** Ticks that ran, and frames they kept. */
  ticks: number
  kept: number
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

export async function recordLoop(o: RecordLoopOptions): Promise<RecordExit> {
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? abortableSleep
  const signal = o.signal ?? new AbortController().signal
  const tick = o.tick ?? (() => o.store.autoSnap({ source: o.settings.source }))
  const maxFailures = o.maxFailures ?? 5
  const dir = o.store.dir
  const sdir = path.join(dir, o.sessionId)
  const started = now()
  let ticks = 0
  let kept = 0
  let failures = 0
  let lastError = ''

  const end = async (reason: RecordExit['reason'], detail?: string): Promise<RecordExit> => {
    if (reason !== 'session_ended') {
      const text = { max_frames: `reached ${o.settings.maxFrames} frames`, max_seconds: `reached ${o.settings.maxSeconds} s`, stopped: 'stopped', capture_failed: `${maxFailures} captures in a row failed: ${detail}` }[reason]
      await markRecorderStopped(dir, o.sessionId, text, now()).catch(() => {})
    }
    return { reason, ticks, kept, ...(detail ? { detail } : {}) }
  }

  for (;;) {
    if (signal.aborted) return end('stopped')
    const active = await readJson<{ sessionId?: string }>(path.join(dir, 'active.json'))
    if (active?.sessionId !== o.sessionId) return end('session_ended')
    if (!(await stat(sdir).then((s) => s.isDirectory(), () => false))) return end('session_ended')
    const session = await readJson<Session>(path.join(sdir, 'session.json'))
    if (!session) return end('session_ended')
    if (session.frames.length >= o.settings.maxFrames) return end('max_frames')
    if (now() - started >= o.settings.maxSeconds * 1000) return end('max_seconds')

    const tickStart = now()
    ticks++
    try {
      const r = await tick()
      if (r.frame) kept++
      failures = 0
    } catch (err) {
      if ((err as { code?: string }).code === 'no_session') return end('session_ended')
      failures++
      lastError = (err as Error).message ?? String(err)
      if (failures >= maxFailures) return end('capture_failed', lastError)
    }
    await sleep(Math.max(0, o.settings.intervalMs - (now() - tickStart)), signal)
  }
}
