// Internal to the proof store: the pure maths of real-timing GIFs. How long each frame shows,
// where a pointer event lands on the GIF's own timeline after idle stretches are cut, the
// cursor's glides and click rings, the list of pictures ffmpeg's concat demuxer plays, and
// the overlay filter script that draws the cursor. All times here are integer milliseconds
// unless a name says seconds; GIF delays are hundredths of a second, so every duration is
// rounded to 10 ms.

import type { Frame, PointerEvent } from './types.ts'

/** Defaults and limits of real timing. */
export const MIN_HOLD_MS = 100
export const DEFAULT_MAX_HOLD_MS = 1500
/** An explicit `snap` frame shows at least this long, so its label can be read. */
export const SNAP_FLOOR_MS = 1000
export const LAST_HOLD_MS = 2000
/** The cursor takes this long to glide to a click or input target. */
export const GLIDE_MS = 400
/** A click ring expands and fades over RING_STAGES steps of RING_STEP_MS. */
export const RING_STAGES = 7
export const RING_STEP_MS = 50
/** Motion is drawn at 20 frames a second. */
export const MOTION_STEP_MS = 50

const round10 = (ms: number) => Math.round(ms / 10) * 10

/**
 * How long each frame shows in a real-timing GIF: from its capture until the next frame's,
 * clamped to [MIN_HOLD_MS, maxHoldMs]; an explicit snap at least SNAP_FLOOR_MS; the last
 * frame LAST_HOLD_MS. `frames` must be sorted by `at`.
 */
export function frameDurations(frames: readonly Pick<Frame, 'at' | 'auto'>[], maxHoldMs = DEFAULT_MAX_HOLD_MS): number[] {
  return frames.map((f, i) => {
    const next = frames[i + 1]
    let d = next ? Math.min(Math.max(next.at - f.at, MIN_HOLD_MS), Math.max(maxHoldMs, MIN_HOLD_MS)) : LAST_HOLD_MS
    if (!f.auto) d = Math.max(d, SNAP_FLOOR_MS)
    return round10(d)
  })
}

/** Start of each frame on the GIF timeline, and the total playing time. */
export function frameStarts(durations: readonly number[]): { starts: number[]; total: number } {
  const starts: number[] = []
  let t = 0
  for (const d of durations) {
    starts.push(t)
    t += d
  }
  return { starts, total: t }
}

/**
 * Maps a wall-clock time onto the GIF timeline. Inside frame i's real interval the time is
 * scaled to the frame's shown duration, so an event just before a change lands just before
 * that change is shown, however much idle time was cut. Before the first frame: 0. After the
 * last frame's capture: real time, capped at its hold.
 */
export function toGifTime(t: number, ats: readonly number[], durations: readonly number[], starts: readonly number[]): number {
  const n = ats.length
  if (n === 0 || t <= ats[0]) return 0
  let i = n - 1
  for (let k = 0; k < n - 1; k++) {
    if (t < ats[k + 1]) {
      i = k
      break
    }
  }
  if (i === n - 1) return starts[i] + Math.min(t - ats[i], durations[i] - 1)
  const gap = ats[i + 1] - ats[i]
  return starts[i] + (gap > 0 ? ((t - ats[i]) * durations[i]) / gap : 0)
}

/**
 * Legacy frames were dated at request start. A screenshot started shortly before an
 * event usually already shows that event's result (the toast after a click).
 * Measured: a browser screenshot takes about 650 ms.
 */
export const CAPTURE_LAG_MS = 700

/**
 * Where a pointer event lands on the GIF timeline. Legacy frames used the request-start
 * clock, so their lag correction lands a nearby event just before the pictured result.
 * Acquisition-clock frames already align with the image; don't move subsequent clicks
 * backwards. Mixed sessions retain the old correction only for their legacy frames.
 */
export function eventGifTime(t: number, ats: readonly number[], durations: readonly number[], starts: readonly number[], acquired?: readonly boolean[]): number {
  const g = toGifTime(t, ats, durations, starts)
  let i = -1
  for (let k = ats.length - 1; k >= 0; k--) {
    if (ats[k] <= t) {
      i = k
      break
    }
  }
  if (i <= 0 || acquired?.[i] || t - ats[i] >= CAPTURE_LAG_MS) return g
  return Math.max(starts[i] - 10, starts[i - 1])
}

/** One glide of the cursor: from (fx, fy) at `from` to (x, y) at `to`, GIF ms, frame pixels. */
export type Glide = { from: number; to: number; fx: number; fy: number; x: number; y: number }
export type Ring = { at: number; x: number; y: number }
export type CursorPlan = { start: { x: number; y: number }; glides: Glide[]; rings: Ring[] }

/**
 * Where the cursor goes: it rests at the centre of the picture, then glides (GLIDE_MS, or less
 * when targets come faster) to each click or input position, arriving when the event happened
 * on the GIF timeline. Each click also gets a ring. `scale` maps CSS pixels of the event's
 * viewport onto the output frame: output width / viewport width.
 */
export function cursorPlan(
  events: readonly PointerEvent[],
  map: (at: number) => number,
  out: { width: number; height: number; total: number }
): CursorPlan {
  const start = { x: Math.round(out.width / 2), y: Math.round(out.height / 2) }
  const glides: Glide[] = []
  const rings: Ring[] = []
  let px = start.x
  let py = start.y
  let prevAt = 0
  const targets = events.filter((e) => e.kind === 'click' || e.kind === 'input').sort((a, b) => a.at - b.at)
  for (const e of targets) {
    const s = e.viewport.width > 0 ? out.width / e.viewport.width : 1
    const x = Math.round(Math.min(Math.max(e.x * s, 0), out.width - 1))
    const y = Math.round(Math.min(Math.max(e.y * s, 0), out.height - 1))
    const to = Math.min(round10(map(e.at)), Math.max(0, out.total - 10))
    const from = Math.max(prevAt, to - GLIDE_MS, 0)
    if (x !== px || y !== py) glides.push({ from, to: Math.max(to, from), fx: px, fy: py, x, y })
    if (e.kind === 'click') rings.push({ at: to, x, y })
    px = x
    py = y
    prevAt = to
  }
  return { start, glides, rings }
}

/** Intervals [a, b) in which something moves; empty when nothing does. */
export function motionIntervals(plan: CursorPlan): [number, number][] {
  const iv: [number, number][] = []
  for (const g of plan.glides) if (g.to > g.from) iv.push([g.from, g.to + MOTION_STEP_MS])
  for (const r of plan.rings) iv.push([r.at, r.at + RING_STAGES * RING_STEP_MS])
  return iv
}

/** One entry of the concat list: which captioned frame, from when, for how long (GIF ms). */
export type Entry = { frame: number; at: number; duration: number }

/**
 * The pictures to play. One entry per frame while nothing moves (its duration is the whole
 * hold, so idle stretches cost one GIF frame); MOTION_STEP_MS entries inside motion intervals
 * so the overlay redraws the cursor and rings. No entry is shorter than 20 ms, except where a
 * frame itself is that short.
 */
export function entries(durations: readonly number[], motion: readonly [number, number][]): Entry[] {
  const { starts, total } = frameStarts(durations)
  const bounds = new Set(starts)
  const points = new Set<number>(starts)
  for (const [a, b] of motion) {
    for (let t = round10(a); t < Math.min(b, total); t += MOTION_STEP_MS) points.add(t)
    if (b < total) points.add(round10(b))
  }
  const sorted = [...points].filter((t) => t >= 0 && t < total).sort((x, y) => x - y)
  // Drop a motion point that crowds a frame boundary or the previous point.
  const kept: number[] = []
  for (let i = 0; i < sorted.length; i++) {
    const t = sorted[i]
    if (!bounds.has(t)) {
      const prev = kept[kept.length - 1]
      const nextBound = sorted.slice(i + 1).find((u) => bounds.has(u)) ?? total
      if ((prev !== undefined && t - prev < 30) || nextBound - t < 30) continue
    }
    kept.push(t)
  }
  const inMotion = (t: number) => motion.some(([a, b]) => t >= a && t < b)
  const frameAt = (t: number) => {
    let i = 0
    while (i + 1 < starts.length && starts[i + 1] <= t) i++
    return i
  }
  const out: Entry[] = []
  for (let i = 0; i < kept.length; i++) {
    const at = kept[i]
    const duration = (kept[i + 1] ?? total) - at
    const frame = frameAt(at)
    const prev = out[out.length - 1]
    if (prev && prev.frame === frame && !inMotion(prev.at) && !inMotion(at)) prev.duration += duration
    else out.push({ frame, at, duration })
  }
  return out
}

/** The ffconcat list: every entry at 100 fps timing so the GIF's centiseconds stay exact. */
export function concatList(list: readonly Entry[], fileOf: (frame: number) => string): string {
  const lines = ['ffconcat version 1.0']
  for (const e of list) lines.push(`file '${fileOf(e.frame)}'`, 'option framerate 100', `duration ${(e.duration / 1000).toFixed(2)}`)
  return lines.join('\n') + '\n'
}

const sec = (ms: number) => (ms / 1000).toFixed(4)
/** Thresholds half a millisecond early, so a frame stamped exactly at a boundary is inside it. */
const edge = (ms: number) => sec(ms - 0.5)

/** One axis of the cursor position as a flat sum: settled offsets plus eased in-flight parts. */
export function axisExpr(start: number, glides: readonly Glide[], axis: 'x' | 'y'): string {
  const terms = [String(start)]
  for (const g of glides) {
    const d = axis === 'x' ? g.x - g.fx : g.y - g.fy
    if (d === 0) continue
    if (g.to <= g.from) {
      terms.push(`${d}*gte(t,${edge(g.to)})`)
      continue
    }
    const u = `((t-${sec(g.from)})/${sec(g.to - g.from)})`
    terms.push(`${d}*(gte(t,${edge(g.to)})+gte(t,${edge(g.from)})*lt(t,${edge(g.to)})*${u}*${u}*(3-2*${u}))`)
  }
  return terms.join('+')
}

/** Sprite anchors: where the arrow's tip and the ring's centre sit inside their PNGs. */
export type SpriteInfo = { cursorTip: { x: number; y: number }; ringCenter: number }

/**
 * The filter script body: overlays the cursor and the ring stages on input 0. Input 1 is the
 * cursor PNG, inputs 2 … 1+RING_STAGES the ring stages. Ends with the label `[v]`.
 */
export function overlayScript(plan: CursorPlan, sprites: SpriteInfo): string {
  const parts: string[] = []
  const x = axisExpr(plan.start.x - sprites.cursorTip.x, plan.glides, 'x')
  const y = axisExpr(plan.start.y - sprites.cursorTip.y, plan.glides, 'y')
  let last = '0:v'
  for (let s = 0; plan.rings.length > 0 && s < RING_STAGES; s++) {
    const on = plan.rings.map((r) => `gte(t,${edge(r.at + s * RING_STEP_MS)})*lt(t,${edge(r.at + (s + 1) * RING_STEP_MS)})`)
    const rx = plan.rings.map((r, k) => `${on[k]}*${r.x - sprites.ringCenter}`).join('+')
    const ry = plan.rings.map((r, k) => `${on[k]}*${r.y - sprites.ringCenter}`).join('+')
    const label = `r${s}`
    parts.push(`[${last}][${2 + s}:v]overlay=x='${rx}':y='${ry}':format=rgb:enable='${on.join('+')}'[${label}]`)
    last = label
  }
  parts.push(`[${last}][1:v]overlay=x='${x}':y='${y}':format=rgb[v]`)
  return parts.join(';\n') + '\n'
}

/**
 * The caption left text for each frame of a real-timing GIF: the latest label at or before the
 * frame, so a label stays up until the next one.
 */
export function stickyLabels(frames: readonly Pick<Frame, 'label'>[]): (string | null)[] {
  let current: string | null = null
  return frames.map((f) => (current = f.label ?? current))
}
