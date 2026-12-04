// Pure panel logic: formatting and state -> view model. No DOM, no Orca; unit-tested in Node.
import type { Proof } from '../core/types.ts'
import type { PanelState, ProofCard } from '../protocol.ts'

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
  | { kind: 'idle'; captionWarning: string | null }
  | {
      kind: 'recording'
      /** `live`: the recorder keeps frames by itself. `paused`: it stopped (a limit, or it died). `manual`: frames only on Add frame. */
      mode: 'live' | 'paused' | 'manual'
      /** "Recording", "Paused: the recorder stopped" or "Manual session". */
      title: string
      /** "3 frames", "No frames yet". */
      count: string
      /** The newest frame: its label, else when it was taken. Null with no frames. */
      newest: string | null
      /** Why the recorder stopped by itself, when it said. */
      stoppedReason: string | null
      startedAt: number
      captionWarning: string | null
    }

export type Body =
  | { kind: 'no-workspace'; title: string; text: string }
  | { kind: 'empty' }
  | { kind: 'gallery'; count: string }

export type View = { header: Header | null; record: RecordView; body: Body }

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
    pf && pf.ffmpeg.ok && !pf.ffmpeg.drawtext ? 'This ffmpeg has no drawtext filter, so frames are saved without captions.' : null
  let record: RecordView
  if (pf && !pf.ffmpeg.ok) {
    record = { kind: 'ffmpeg-missing', hint: pf.ffmpeg.hint ?? 'Install ffmpeg and make sure it is on your PATH.', version: pf.ffmpeg.version }
  } else if (state.active) {
    const { frames, recorder } = state.active
    const stopped = state.active.recorderStopped
    const mode = recorder ? 'live' : stopped || frames.some((f) => f.auto) ? 'paused' : 'manual'
    const newest = frames.at(-1)
    record = {
      kind: 'recording',
      mode,
      title: mode === 'live' ? 'Recording' : mode === 'paused' ? 'Paused: the recorder stopped' : 'Manual session',
      count: frames.length ? plural(frames.length, 'frame') : 'No frames yet',
      newest: newest
        ? newest.label
          ? `Newest: ${newest.label}`
          : `Newest: frame ${frames.length}, ${formatRelative(newest.at, now, locale)}`
        : null,
      stoppedReason: mode === 'paused' && stopped?.reason ? stopped.reason : null,
      startedAt: state.active.startedAt,
      captionWarning
    }
  } else {
    record = { kind: 'idle', captionWarning }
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
  frames: string
  size: string
  dims: string
  markdown: string
  /** Width / height for the image box before the GIF loads. */
  aspect: number
  /** Changes when the GIF file changes, so the cached bytes are refetched. */
  cacheKey: string
}

export function cardOf(proof: ProofCard, now: number, locale?: string): CardView {
  const w = proof.width > 0 ? proof.width : 16
  const h = proof.height > 0 ? proof.height : 9
  return {
    id: proof.id,
    title: proofTitle(proof),
    alt: altText(proof),
    when: formatRelative(proof.createdAt, now, locale),
    whenTitle: formatAbsolute(proof.createdAt, locale),
    branch: proof.branch,
    frames: plural(proof.frameCount, 'frame'),
    size: formatBytes(proof.bytes),
    dims: proof.width && proof.height ? `${proof.width}×${proof.height}` : '',
    markdown: markdownFor(proof),
    aspect: w / h,
    cacheKey: `${proof.id}:${proof.createdAt}:${proof.bytes}`
  }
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
