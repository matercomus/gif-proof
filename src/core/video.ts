// Turning a session's still frames into the facts `finish` needs to cut a video proof:
// which stills prove where the page sits in the recording, which stretch to cut, and the
// captions. Pure functions; the store does the I/O.

import type { Frame } from './types.ts'
import { CAPTURE_LAG_MS } from './timeline.ts'
import { TIME_OFFSETS } from './screencast.ts'

/** A still whose picture stayed on screen for a while, and the video time to look for it. */
export type Moment = { frame: Frame; index: number; atMs: number }

/** How long a still stretch must last for `locate` to find its picture (it looks up to 550 ms on). */
export const MIN_STRETCH_MS = CAPTURE_LAG_MS + Math.max(...TIME_OFFSETS) + 100
/** The two moments must be at least this far apart, so the second really checks the first. */
export const MIN_VERIFY_GAP_MS = 1500
/** How long the video runs on after the last change. */
export const END_HOLD_MS = 1000

/**
 * The stills `locate` checks: the frame on screen longest, then a second moment far from it,
 * at the same pixel size. A frame's picture is taken up to CAPTURE_LAG_MS after its `at` and
 * holds until the next frame's `at`. With one long stretch only, the second moment is the
 * same frame near the end of it. Null when the session gives no two such moments.
 *
 * `size(i)` is the pixel size of frame i (null when unreadable); `startedAt` and `endAt` are
 * the recording's wall-clock bounds.
 */
export function locateMoments(
  frames: readonly Frame[],
  size: (i: number) => { width: number; height: number } | null,
  startedAt: number,
  endAt: number
): { first: Moment; verify: Moment } | null {
  type Stretch = { index: number; from: number; to: number }
  const stretches: Stretch[] = []
  frames.forEach((f, i) => {
    if (f.source === 'file' || !size(i)) return
    const from = Math.max(f.at + CAPTURE_LAG_MS, startedAt)
    const to = Math.min(frames[i + 1]?.at ?? endAt, endAt)
    if (to - from >= MIN_STRETCH_MS) stretches.push({ index: i, from, to })
  })
  if (!stretches.length) return null
  const longest = stretches.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a))
  const s0 = size(longest.index)!
  // `locate` tries TIME_OFFSETS after the moment it is given; aim the first one at the stretch start.
  const lead = Math.min(...TIME_OFFSETS)
  const moment = (st: Stretch, at: number): Moment => ({ frame: frames[st.index], index: st.index, atMs: Math.round(at - startedAt) })
  const first = moment(longest, longest.from - lead)
  const sameSize = stretches.filter((st) => st !== longest && size(st.index)!.width === s0.width && size(st.index)!.height === s0.height)
  const far = sameSize
    .map((st) => ({ st, gap: Math.abs(st.from - longest.from) }))
    .filter((c) => c.gap >= MIN_VERIFY_GAP_MS)
    .sort((a, b) => b.gap - a.gap)[0]
  if (far) return { first, verify: moment(far.st, far.st.from - lead) }
  // One stretch only: look again near its end, when it is long enough.
  const lateAt = longest.to - Math.max(...TIME_OFFSETS) - 50
  if (lateAt - longest.from >= MIN_VERIFY_GAP_MS) return { first, verify: moment(longest, lateAt) }
  return null
}

/**
 * The cut, in video time: from the first kept frame to the last change plus END_HOLD_MS,
 * inside the recording.
 */
export function cutRange(frames: readonly Frame[], startedAt: number, durationMs: number): { fromMs: number; toMs: number } {
  const fromMs = Math.max(0, frames[0].at - startedAt)
  const last = frames[frames.length - 1].at + CAPTURE_LAG_MS + END_HOLD_MS - startedAt
  return { fromMs, toMs: Math.max(fromMs, Math.min(durationMs > 0 ? durationMs : last, last)) }
}

/** Labels as captions in video time; each stays up until the next (renderScreencast holds them). */
export function videoCaptions(frames: readonly Frame[], startedAt: number): { atMs: number; text: string }[] {
  return frames.filter((f) => f.label && f.label.trim()).map((f) => ({ atMs: Math.max(0, f.at - startedAt), text: f.label as string }))
}

/** One plain sentence from an error message: capitalised, one final full stop. */
export function sentence(text: string): string {
  const t = text.trim().replace(/[.\s]+$/, '')
  return t ? `${t[0].toUpperCase()}${t.slice(1)}.` : 'Unknown reason.'
}
