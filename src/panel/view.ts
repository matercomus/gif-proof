// Pure panel logic: formatting and state -> view model. No DOM, no Orca; unit-tested in Node.
import type { Proof, Session } from '../core/types.ts'
import type { PanelState, ProofCard } from '../protocol.ts'
import { isInternalProofPath } from '../core/proof-paths.ts'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  const mb = kb / 1024
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`
}

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 days ago", then a date. */
export function formatRelative(at: number, now: number, locale?: string): string {
  const s = Math.round((now - at) / 1000)
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.round(h / 24)
  if (d === 1) return 'yesterday'
  if (d < 7) return `${d} days ago`
  const date = new Date(at)
  const sameYear = date.getFullYear() === new Date(now).getFullYear()
  return date.toLocaleDateString(locale, sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' })
}

export function formatAbsolute(at: number, locale?: string): string {
  return new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

/** A length of time for people: "4.5 s", "12 s", "1 min 5 s", "10 min", "1 h 30 min". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 10_000) return `${Math.round(ms / 100) / 10} s`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
  const h = Math.floor(m / 60)
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`
}

/** A running clock: "0:07", "12:30", "1:02:03". */
export function formatClock(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const sec = String(t % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

/** The Markdown embed: the worker's (the CLI's own format) when it sent one. */
export function markdownFor(proof: Proof & { markdown?: string }): string {
  if (proof.markdown) return proof.markdown
  const alt = proof.labels.length ? proof.labels.join(' → ') : `GIF proof ${proof.id}`
  return `![${alt.replace(/[[\]]/g, '')}](${proof.embedPath})`
}

/** What the card is about: its first step label, else the file name. */
export function proofTitle(proof: Proof): string {
  return proof.labels[0] ?? `${proof.id}.gif`
}

export function altText(proof: Proof): string {
  const steps = proof.labels.length ? `: ${proof.labels.join(', then ')}` : ''
  return `GIF proof, ${plural(proof.frameCount, 'frame')}${steps}`
}

export type PanelError = { code: string; message: string }

const PANEL_CODES = [
  'no_session',
  'session_active',
  'ffmpeg_missing',
  'capture_failed',
  'no_frames',
  'not_found',
  'invalid',
  'encode_failed',
  'no_workspace',
  'not_local',
  'unknown_workspace',
  'store_unavailable',
  'no_panel'
] as const
const CODE_PREFIX = new RegExp(`(?:^|: )(${PANEL_CODES.join('|')}): ([\\s\\S]*)$`)

/**
 * Reads back what a request rejected with. The worker sends `<code>: <message>` because Orca
 * passes only host codes through; host errors (`timeout`, `unavailable`) keep their own code.
 */
export function parseError(err: unknown): PanelError {
  const raw =
    err instanceof Error ? err.message : typeof err === 'string' ? err : String((err as { message?: unknown } | null)?.message ?? err)
  const hostCode = (err as { code?: unknown } | null)?.code
  const m = CODE_PREFIX.exec(raw.trim())
  if (m) return { code: m[1], message: m[2].trim() }
  return { code: typeof hostCode === 'string' ? hostCode : 'action_failed', message: raw.trim() || 'The request failed.' }
}

/** A sentence a person can act on, for an error the panel shows. */
export function errorSentence(e: PanelError, doing: string): string {
  switch (e.code) {
    case 'timeout':
      return `${doing} took too long. Try again.`
    case 'unavailable':
      return `The plugin's worker is not running, so ${doing.toLowerCase()} failed. Try again in a moment.`
    case 'store_unavailable':
      return `${e.message} The plugin may be mid-update; try again.`
    // The store's own wording for these names CLI flags; the panel has buttons instead.
    case 'no_frames':
      return 'Nothing to export yet: no frame has been kept. Wait for the screen to change, or press Add frame.'
    case 'session_active':
      return 'A recording is already running in this workspace. Stop & export it, or discard it, first.'
    case 'capture_failed':
      return `Couldn't capture the screen: neither this workspace's browser tab nor the Orca window answered. Try again.`

    default: {
      const msg = e.message || `${doing} failed.`
      return /[.!?]$/.test(msg) ? msg : `${msg}.`
    }
  }
}

// ----- view model ---------------------------------------------------------------------------

export type Header = {
  title: string
  branch: string | null
  /** e.g. "Updated 3 min ago"; absolute time in `updatedTitle`. */
  updated: string
  updatedTitle: string
  pinned: boolean
}

export type RecordView =
  | { kind: 'hidden' }
  | { kind: 'ffmpeg-missing'; hint: string; version: string | null }
  | {
      kind: 'idle'
      /** What Record captures and how long it may run. */
      note: string
      captionWarning: string | null
      /** Offer the "Video (30 fps)" checkbox: true screen recording works here. */
      videoOption: boolean
    }
  | RecordingView

/**
 * A session's banner and controls.
 * - `live`: the recorder captures a browser tab; the banner counts frames and time.
 * - `window`: the recorder captures the Orca window, or a true video of it runs, and the window
 *   shows this panel. Every visible change here would become a frame (or show in the video),
 *   so the banner is static.
 * - `stopped`: the recorder gave up by itself (a limit, failures) or was stopped from outside.
 * - `manual`: no recorder ever ran; frames come only from Add frame.
 */
export type RecordingView = {
  kind: 'recording'
  mode: 'live' | 'window' | 'stopped' | 'manual'
  title: string
  /** The line under the title; null for `window`. */
  detail: string | null
  /** The newest frame ("Newest: Saved the form"); null for `window`, `stopped` and with no frames. */
  newest: string | null
  frames: number
  /** Stop & export (or Export GIF) needs a frame first, in every mode. */
  canExport: boolean
  /** The banner shows a clock, so the panel redraws it every second. */
  ticks: boolean
  captionWarning: string | null
  /** Video was asked for and does not record ("Video is off: …"); the session records stills. */
  videoOff: string | null
}

export type Body =
  | { kind: 'no-workspace'; title: string; text: string }
  | { kind: 'empty' }
  | { kind: 'gallery'; count: string }

export type View = { header: Header | null; record: RecordView; body: Body }

/** Whether a running recorder shows the Orca window (so the panel must hold still). */
export function recordsWindow(session: Session | null): boolean {
  if (session?.video) return true
  if (!session?.recorder) return false
  if (session.recorder.source === 'window') return true
  return session.frames.at(-1)?.source === 'window'
}

/** Panel wording for why the recorder stopped; the recorder's own `reason` for a code it does not know. */
export function stoppedText(stopped: NonNullable<Session['recorderStopped']>): string {
  const n = /(\d+)/.exec(stopped.reason)?.[1]
  switch (stopped.code) {
    case 'max_frames':
      return n ? `Stopped at the ${n}-frame limit.` : 'Stopped at the frame limit.'
    case 'max_seconds':
      return n ? `Stopped after ${formatDuration(Number(n) * 1000)}.` : 'Stopped at the time limit.'
    case 'capture_failed':
      return 'Capture kept failing, so the recorder stopped.'
    case 'stopped':
      return 'The recorder was stopped.'
    default: {
      const r = String(stopped.reason ?? '').trim()
      return r ? `${r[0].toUpperCase()}${r.slice(1)}${/[.!?]$/.test(r) ? '' : '.'}` : 'The recorder stopped.'
    }
  }
}

/** The line for `Session.videoUnavailable`: "Video is off: <why>." */
export function videoOffText(why: string | null | undefined): string | null {
  let r = String(why ?? '').trim()
  if (!r) return null
  if (!/[.!?]$/.test(r)) r += '.'
  if (/^video\b/i.test(r)) return `${r[0].toUpperCase()}${r.slice(1)}`
  return `Video is off: ${/^[A-Z][a-z]/.test(r) ? r[0].toLowerCase() + r.slice(1) : r}`
}

export function recordingOf(session: Session, now: number, locale?: string, captionWarning: string | null = null): RecordingView {
  const { frames, recorder } = session
  const n = frames.length
  const newestFrame = frames.at(-1)
  const count = n ? plural(n, 'frame') : 'no frames yet'
  const videoOff = session.video ? null : videoOffText(session.videoUnavailable)
  const base = { kind: 'recording' as const, frames: n, canExport: n > 0, captionWarning, videoOff }
  if (session.video) {
    return { ...base, mode: 'window', title: 'Recording video', detail: null, newest: null, ticks: false }
  }
  if (recorder && recordsWindow(session)) {
    return { ...base, mode: 'window', title: 'Recording the Orca window', detail: null, newest: null, ticks: false }
  }
  if (recorder) {
    const source = newestFrame?.source ?? (recorder.source === 'auto' ? null : recorder.source)
    const what = source === 'browser' ? 'Browser tab' : source === 'file' ? 'Image files' : 'Finding what to record'
    const elapsed = formatClock(now - recorder.startedAt)
    return {
      ...base,
      mode: 'live',
      title: 'Recording',
      detail: `${what} · ${count} · ${elapsed} of ${formatDuration(recorder.maxSeconds * 1000)}`,
      newest: newestFrame
        ? newestFrame.label
          ? `Newest: ${newestFrame.label}`
          : `Newest: frame ${n}, ${formatRelative(newestFrame.at, now, locale)}`
        : null,
      ticks: true
    }
  }
  const stopped = session.recorderStopped
  if (stopped || frames.some((f) => f.auto)) {
    const why = stopped ? stoppedText(stopped) : 'The recorder is no longer running.'
    const next = n ? `${plural(n, 'frame')} kept. Export what you have, or discard.` : 'No frame was kept: discard, or press Add frame.'
    return { ...base, mode: 'stopped', title: 'Recorder stopped', detail: `${why} ${next}`, newest: null, ticks: false }
  }
  return {
    ...base,
    mode: 'manual',
    title: 'Manual session',
    detail: n ? plural(n, 'frame') : 'No frames yet: press Add frame at each step.',
    newest: newestFrame?.label ? `Newest: ${newestFrame.label}` : null,
    ticks: false
  }
}

export function viewOf(state: PanelState, now: number, locale?: string): View {
  if (!state.workspace) {
    const u = state.unavailable
    const body: Body =
      u?.reason === 'remote'
        ? {
            kind: 'no-workspace',
            title: `${u.name} is on another machine`,
            text: 'GIF proofs are saved in local worktrees only. Focus a workspace on this computer to see and record its proofs.'
          }
        : {
            kind: 'no-workspace',
            title: 'No workspace focused',
            text: 'Proofs belong to a worktree. Select a workspace in the sidebar to see the GIFs its agents recorded.'
          }
    return { header: null, record: { kind: 'hidden' }, body }
  }
  const header: Header = {
    title: state.workspace.name,
    branch: state.workspace.branch,
    updated: `Updated ${formatRelative(state.changedAt, now, locale)}`,
    updatedTitle: `Last change seen ${formatAbsolute(state.changedAt, locale)}`,
    pinned: state.debug.workspaceId !== null
  }
  const pf = state.preflight
  const captionWarning =
    pf && pf.ffmpeg.ok && !pf.ffmpeg.drawtext ? 'This ffmpeg has no drawtext filter, so GIFs are exported without captions.' : null
  let record: RecordView
  if (pf && !pf.ffmpeg.ok) {
    record = { kind: 'ffmpeg-missing', hint: pf.ffmpeg.hint ?? 'Install ffmpeg and make sure it is on your PATH.', version: pf.ffmpeg.version }
  } else if (state.active) {
    record = recordingOf(state.active, now, locale, captionWarning)
  } else {
    const limits = state.recorderLimits
    const stops = limits ? ` Stops itself after ${formatDuration(limits.maxSeconds * 1000)}.` : ''
    record = {
      kind: 'idle',
      note: `Records this workspace's browser tab, or the Orca window if none.${stops}`,
      captionWarning,
      videoOption: pf?.screencast?.ok === true
    }
  }
  const body: Body = state.proofs.length === 0 ? { kind: 'empty' } : { kind: 'gallery', count: plural(state.proofs.length, 'proof') }
  return { header, record, body }
}

export type CardView = {
  id: string
  title: string
  alt: string
  when: string
  whenTitle: string
  branch: string | null
  /** Recorded on a branch other than the workspace's current one. */
  otherBranch: boolean
  frames: string
  /** How long it plays ("12 s"); empty when unknown. The video's length when there is one. */
  duration: string
  /** The proof has an MP4: the card plays it, and falls back to the GIF when it will not play. */
  video: boolean
  size: string
  dims: string
  /** frames · duration · size · dims */
  nums: string
  markdown: string
  /** The copy `finish --out` put in the repository, which Delete removes too; null when there is none. */
  copy: string | null
  /** Width / height for the image box before the GIF loads. */
  aspect: number
  /** Changes when the GIF file changes, so the cached bytes are refetched. */
  cacheKey: string
}

/** `wsBranch`: the workspace's current branch; leave it out when unknown (no tag then). */
export function cardOf(proof: ProofCard, now: number, locale?: string, wsBranch?: string | null): CardView {
  const w = proof.width > 0 ? proof.width : 16
  const h = proof.height > 0 ? proof.height : 9
  const frames = plural(proof.frameCount, 'frame')
  const video = !!proof.video?.path
  const duration =
    video && proof.video!.durationMs > 0
      ? formatDuration(proof.video!.durationMs)
      : proof.durationMs > 0
      ? formatDuration(proof.durationMs)
      : proof.fps > 0 && proof.frameCount > 0
        ? formatDuration((proof.frameCount / proof.fps) * 1000)
        : ''
  const size = formatBytes(proof.bytes)
  const dims = proof.width && proof.height ? `${proof.width}×${proof.height}` : ''
  return {
    id: proof.id,
    title: proofTitle(proof),
    alt: altText(proof),
    when: formatRelative(proof.createdAt, now, locale),
    whenTitle: formatAbsolute(proof.createdAt, locale),
    branch: proof.branch,
    otherBranch: wsBranch !== undefined && (proof.branch ?? null) !== (wsBranch ?? null),
    frames,
    duration,
    video,
    size,
    dims,
    nums: [frames, duration, size, dims].filter(Boolean).join(' · '),
    markdown: markdownFor(proof),
    copy: proof.embedPath && !isInternalProofPath(proof.embedPath) ? proof.embedPath : null,
    aspect: w / h,
    cacheKey: `${proof.id}:${proof.createdAt}:${proof.bytes}`
  }
}

/** The newest proof autoplays; the rest show a still frame until Play. */
export function autoplays(proofs: readonly { id: string }[], id: string): boolean {
  return proofs[0]?.id === id
}

/** Base64 pieces from `proofs.read` back to bytes. */
export function joinChunks(chunks: readonly string[]): Uint8Array {
  const parts = chunks.map((b64) => {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  })
  const total = parts.reduce((n, p) => n + p.length, 0)
  const all = new Uint8Array(total)
  let at = 0
  for (const p of parts) {
    all.set(p, at)
    at += p.length
  }
  return all
}
