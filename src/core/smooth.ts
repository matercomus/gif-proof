// Smooth recording, the default mode: real motion instead of a slideshow. A headless Chrome
// runs the page; the recorder process streams its screen with the DevTools screencast (every
// repaint, up to about 30 frames a second); agents drive the page through `act`, which glides
// a drawn cursor to each target, ripples on clicks, types visibly and scrolls smoothly. At
// finish the stream is resampled to a steady frame rate: the stretches around actions play in
// real time, the idle waits between them are cut, and every `snap` holds its still (with its
// label and annotations) long enough to read.

import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Annotation } from './annotations.ts'
import { CdpSession, connectPage, launchChrome } from './cdp.ts'
import { makeTempProfile, removeTempProfile } from './browser-profile.ts'
import { pageScript } from './smooth-page.ts'

/** The browser's viewport, CSS pixels at device scale 1, so screenshot pixels equal CSS pixels. */
export const SMOOTH_VIEWPORT = { width: 1280, height: 800 }
/** Output frame rate: 20 fps is 5 GIF centiseconds per frame, so timing stays exact. */
export const SMOOTH_FPS = 20
/** Real time kept before and after each action, so its cause and result both show. */
export const LEAD_MS = 250
export const TAIL_MS = 900
/** Real time kept from the start of recording (the page as it was). */
export const START_KEEP_MS = 900
/** How long a snap's still is held, and the last picture before the GIF loops. */
export const HOLD_MS = 1600
export const LAST_HOLD_MS = 1500
/** JPEG quality of streamed frames: high enough that the GIF palette, not the JPEG, sets the look. */
export const SCREENCAST_QUALITY = 80
/** A snap's caption stays up this long after its hold, unless the next label comes first. */
export const LABEL_TAIL_MS = 1500
/** Frames closer together than this are not stored (caps the stream near 60 fps; output samples it at SMOOTH_FPS). */
export const MIN_FRAME_GAP_MS = 15

export const SMOOTH_DIR = 'smooth'
export const RAW_DIR = 'raw'
const FRAMES_LOG = 'frames.jsonl'
const ACTIONS_LOG = 'actions.jsonl'

export type RawFrame = { t: number; file: string }
export type ActionSpan = { verb: string; start: number; end: number }
export type Hold = { t: number; file: string; label: string | null; ms?: number }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

// ------------------------------------------------------------------ recorder process

export type SmoothRecordOptions = {
  /** The session folder. */
  sdir: string
  chrome: string
  url: string | null
  annotations: Annotation[]
  viewport?: { width: number; height: number }
  /**
   * A named persistent profile folder (`start --profile`), kept after the recording. When
   * absent, the browser gets a fresh temporary profile, deleted when the recorder exits.
   */
  profileDir?: string | null
  maxSeconds: number
  signal: AbortSignal
  /** Called once the browser answers, with its DevTools port, pid and profile folder. */
  ready: (info: { port: number; pid: number; profileDir: string }) => Promise<void>
  /** Whether the session is still the active one; polled twice a second. */
  stillActive: () => Promise<boolean>
  now?: () => number
}

export type SmoothRecordExit = { reason: 'session_ended' | 'stopped' | 'max_seconds' | 'browser_closed'; frames: number }

/** Runs the browser and the screencast until the session ends. Owns (and closes) Chrome. */
export async function smoothRecord(o: SmoothRecordOptions): Promise<SmoothRecordExit> {
  const now = o.now ?? Date.now
  const vp = o.viewport ?? SMOOTH_VIEWPORT
  const base = path.join(o.sdir, SMOOTH_DIR)
  await mkdir(path.join(base, RAW_DIR), { recursive: true })
  // Never the person's own profile: a fresh temporary one, or a named one gif-proof owns.
  const temp = !o.profileDir
  const profileDir = o.profileDir ?? (await makeTempProfile(path.basename(o.sdir)))
  if (!temp) await mkdir(profileDir, { recursive: true, mode: 0o700 })
  let chrome: Awaited<ReturnType<typeof launchChrome>>
  try {
    chrome = await launchChrome(o.chrome, profileDir, vp)
  } catch (err) {
    if (temp) await removeTempProfile(profileDir)
    throw err
  }
  const kill = () => {
    try {
      chrome.child.kill('SIGKILL')
    } catch {}
  }
  process.once('exit', kill)
  let cdp: CdpSession | null = null
  let count = 0
  let lastT = 0
  const writes = new Set<Promise<void>>()
  try {
    cdp = await connectPage(chrome.port)
    await cdp.send('Page.enable')
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false })
    const script = pageScript(o.annotations)
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script })
    await cdp.evaluate(script)
    const session = cdp
    session.on('Page.screencastFrame', (p) => {
      const sid = p.sessionId as number
      session.send('Page.screencastFrameAck', { sessionId: sid }).catch(() => {})
      const t = now()
      if (t - lastT < MIN_FRAME_GAP_MS) return
      lastT = t
      const file = `${RAW_DIR}/${String(++count).padStart(6, '0')}.jpg`
      const w = (async () => {
        await writeFile(path.join(base, file), Buffer.from(p.data as string, 'base64'))
        await appendFile(path.join(base, FRAMES_LOG), JSON.stringify({ t, file }) + '\n')
      })().catch(() => {}).finally(() => writes.delete(w))
      writes.add(w)
    })
    // The start page loads before streaming begins, so the GIF never opens on a blank frame.
    if (o.url) {
      const loaded = cdp.once('Page.loadEventFired', 20_000)
      await cdp.send('Page.navigate', { url: o.url })
      await loaded
      await cdp.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))').catch(() => {})
    }
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: SCREENCAST_QUALITY, maxWidth: vp.width, maxHeight: vp.height, everyNthFrame: 1 })
    await o.ready({ port: chrome.port, pid: chrome.child.pid ?? 0, profileDir })
    const started = now()
    let reason: SmoothRecordExit['reason'] = 'stopped'
    let gone = false
    cdp.closed.then(() => (gone = true))
    for (;;) {
      if (o.signal.aborted) break
      if (gone || chrome.child.exitCode !== null) {
        reason = 'browser_closed'
        break
      }
      if (now() - started >= o.maxSeconds * 1000) {
        reason = 'max_seconds'
        break
      }
      if (!(await o.stillActive())) {
        reason = 'session_ended'
        break
      }
      await new Promise<void>((r) => {
        const t = setTimeout(r, 500)
        o.signal.addEventListener('abort', () => (clearTimeout(t), r()), { once: true })
      })
    }
    await cdp.send('Page.stopScreencast').catch(() => {})
    await Promise.all([...writes])
    return { reason, frames: count }
  } finally {
    await Promise.all([...writes])
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {})
      cdp.close()
    }
    await sleep(200)
    kill()
    process.off('exit', kill)
    if (temp) {
      if (chrome.child.exitCode === null && chrome.child.signalCode === null) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 2000)
          chrome.child.once('exit', () => (clearTimeout(t), r()))
        })
      }
      await removeTempProfile(profileDir)
    }
  }
}

// ------------------------------------------------------------------ actions (`act`)

export type ActVerb = 'goto' | 'click' | 'fill' | 'type' | 'press' | 'hover' | 'scroll' | 'wait'
export const ACT_VERBS: readonly ActVerb[] = ['goto', 'click', 'fill', 'type', 'press', 'hover', 'scroll', 'wait']

/** How long the cursor takes to cross `dist` pixels: quick for short hops, never a teleport. */
export function glideMs(dist: number): number {
  return Math.round(clamp(260 + dist * 0.55, 350, 950))
}

/** How long a smooth scroll of `dy` pixels takes. */
export function scrollMs(dy: number): number {
  return Math.round(clamp(320 + Math.abs(dy) * 0.45, 450, 1500))
}

/** Delay between typed characters: brisk, and a long value still types in about 1.5 s. */
export function typeDelayMs(length: number): number {
  return Math.round(clamp(1500 / Math.max(1, length), 18, 70))
}

const KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
}

type Box = { x: number; y: number; width: number; height: number; vw: number; vh: number }

/** Runs one page call, retrying while a navigation replaces the document. */
async function evalRetry<T>(cdp: CdpSession, expr: string, tries = 25): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await cdp.evaluate<T>(expr)
    } catch (err) {
      const msg = (err as Error).message
      if (i >= tries || !/context|destroyed|navigat|__gp|not defined|Cannot read/i.test(msg)) throw err
      await sleep(120)
    }
  }
}

/** Installs the page script when this document lacks it (the first page, or after a crash). */
async function ensureScript(cdp: CdpSession, annotations: Annotation[]): Promise<void> {
  const has = await cdp.evaluate<boolean>('!!window.__gp').catch(() => false)
  if (!has) await evalRetry(cdp, pageScript(annotations))
}

/** Waits until the page has loaded and painted after an action. */
async function settle(cdp: CdpSession, annotations: Annotation[], tailMs: number): Promise<void> {
  const end = Date.now() + 15_000
  await sleep(60)
  while (Date.now() < end) {
    const state = await cdp.evaluate<string>('document.readyState').catch(() => 'loading')
    if (state === 'complete' || state === 'interactive') break
    await sleep(100)
  }
  await ensureScript(cdp, annotations)
  await evalRetry(cdp, 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
  await sleep(tailMs)
}

async function target(cdp: CdpSession, selector: string): Promise<{ x: number; y: number; box: Box }> {
  const sel = JSON.stringify(selector)
  let box = await evalRetry<Box | null>(cdp, `window.__gp.rect(${sel})`)
  if (!box) throw new Error(`No element matches ${selector}`)
  // Off screen: glide the page to it first, the way a person scrolls before clicking.
  if (box.y < 0 || box.y + box.height > box.vh) {
    const y = await cdp.evaluate<number>('window.__gp.scrollY()')
    const to = y + box.y + box.height / 2 - box.vh / 2
    await cdp.evaluate(`window.__gp.scrollTo(${to}, ${scrollMs(to - y)})`)
    await sleep(120)
    box = await evalRetry<Box | null>(cdp, `window.__gp.rect(${sel})`)
    if (!box) throw new Error(`No element matches ${selector}`)
  }
  const x = Math.round(clamp(box.x + box.width / 2, 1, box.vw - 2))
  const y = Math.round(clamp(box.y + box.height / 2, 1, box.vh - 2))
  return { x, y, box }
}

async function glideTo(cdp: CdpSession, x: number, y: number): Promise<void> {
  const from = await cdp.evaluate<{ x: number; y: number }>('window.__gp.pos()')
  await cdp.evaluate(`window.__gp.move(${x}, ${y}, ${glideMs(Math.hypot(x - from.x, y - from.y))})`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
}

async function clickAt(cdp: CdpSession, x: number, y: number): Promise<void> {
  await sleep(90)
  const ripple = cdp.evaluate(`window.__gp.ripple(${x}, ${y})`).catch(() => {})
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await sleep(70)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  // The ripple outlives a navigation only on the old page; never wait on it for long.
  await Promise.race([ripple, sleep(600)])
}

async function typeText(cdp: CdpSession, text: string): Promise<void> {
  const chars = Array.from(text)
  const delay = typeDelayMs(chars.length)
  for (const c of chars) {
    await cdp.send('Input.insertText', { text: c })
    await sleep(delay)
  }
}

async function pressKey(cdp: CdpSession, name: string): Promise<void> {
  const k = KEYS[name] ?? (Array.from(name).length === 1 ? { key: name, code: '', keyCode: name.toUpperCase().charCodeAt(0), text: name } : null)
  if (!k) throw new Error(`Unknown key ${name}; use one character or ${Object.keys(KEYS).join(', ')}`)
  const common = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode }
  await cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...common, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
}

export type ActOptions = { sdir: string; port: number; annotations: Annotation[]; verb: ActVerb; args: string[]; now?: () => number }

/** One visible action in the recording browser; logs its span for the timeline. */
export async function act(o: ActOptions): Promise<{ verb: ActVerb; ms: number; url: string }> {
  const now = o.now ?? Date.now
  const cdp = await connectPage(o.port)
  const start = now()
  try {
    await cdp.send('Page.enable')
    await ensureScript(cdp, o.annotations)
    const [a0, a1] = o.args
    switch (o.verb) {
      case 'goto': {
        if (!a0) throw new Error('act goto needs a URL')
        const loaded = cdp.once('Page.loadEventFired', 20_000)
        const r = await cdp.send<{ errorText?: string }>('Page.navigate', { url: a0 })
        if (r.errorText) throw new Error(`Could not open ${a0}: ${r.errorText}`)
        await loaded
        await settle(cdp, o.annotations, 450)
        break
      }
      case 'click':
      case 'hover': {
        if (!a0) throw new Error(`act ${o.verb} needs a CSS selector`)
        const { x, y } = await target(cdp, a0)
        await glideTo(cdp, x, y)
        if (o.verb === 'click') await clickAt(cdp, x, y)
        await settle(cdp, o.annotations, o.verb === 'click' ? 500 : 350)
        break
      }
      case 'fill': {
        if (!a0 || a1 === undefined) throw new Error('act fill needs a CSS selector and a value')
        const { x, y } = await target(cdp, a0)
        await glideTo(cdp, x, y)
        await clickAt(cdp, x, y)
        // Clear what was there, as a person would select it and type over it.
        await cdp.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(a0)}); if (el && 'select' in el) el.select(); })()`)
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 })
        await typeText(cdp, a1)
        await settle(cdp, o.annotations, 300)
        break
      }
      case 'type': {
        if (a0 === undefined) throw new Error('act type needs text')
        await typeText(cdp, a0)
        await settle(cdp, o.annotations, 300)
        break
      }
      case 'press': {
        if (!a0) throw new Error('act press needs a key, such as Enter')
        await pressKey(cdp, a0)
        await settle(cdp, o.annotations, 500)
        break
      }
      case 'scroll': {
        if (!a0) throw new Error('act scroll needs pixels (600, -300), top, bottom or a CSS selector')
        const y = await evalRetry<number>(cdp, 'window.__gp.scrollY()')
        let to: number
        if (/^[+-]?\d+$/.test(a0)) to = y + Number(a0)
        else if (a0 === 'top') to = 0
        else if (a0 === 'bottom') to = await cdp.evaluate<number>('document.scrollingElement.scrollHeight')
        else {
          const box = await evalRetry<Box | null>(cdp, `window.__gp.rect(${JSON.stringify(a0)})`)
          if (!box) throw new Error(`No element matches ${a0}`)
          to = y + box.y - Math.round(box.vh * 0.2)
        }
        await cdp.evaluate(`window.__gp.scrollTo(${Math.round(to)}, ${scrollMs(to - y)})`)
        await settle(cdp, o.annotations, 350)
        break
      }
      case 'wait': {
        const ms = Number(a0 ?? 1000)
        if (!Number.isFinite(ms) || ms < 0 || ms > 30_000) throw new Error('act wait takes milliseconds, 0 to 30000')
        await sleep(ms)
        break
      }
    }
    const url = await cdp.evaluate<string>('location.href').catch(() => '')
    const end = now()
    await appendFile(path.join(o.sdir, SMOOTH_DIR, ACTIONS_LOG), JSON.stringify({ verb: o.verb, start, end }) + '\n')
    return { verb: o.verb, ms: end - start, url }
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ snap stills

/**
 * A PNG of the viewport for a snap, and the selector annotations resolved to pixel boxes
 * (screenshot pixels equal CSS pixels at device scale 1). A selector that matches nothing, or
 * lies outside the viewport, fails: a mark must show what its label claims.
 */
export async function smoothStill(port: number, annotations: Annotation[]): Promise<{ png: Buffer; resolved: Annotation[] }> {
  const cdp = await connectPage(port)
  try {
    await ensureScript(cdp, [])
    const resolved: Annotation[] = []
    for (const a of annotations) {
      if (!a.selector) {
        resolved.push(a)
        continue
      }
      const box = await evalRetry<Box | null>(cdp, `window.__gp.rect(${JSON.stringify(a.selector)})`)
      if (!box || box.width <= 0 || box.height <= 0) throw new Error(`No visible element matches ${a.selector}`)
      const x = Math.max(0, box.x)
      const y = Math.max(0, box.y)
      const right = Math.min(box.vw, box.x + box.width)
      const bottom = Math.min(box.vh, box.y + box.height)
      if (right <= x || bottom <= y) throw new Error(`${a.selector} is outside the viewport; bring it into view with act scroll first`)
      const { selector: _s, ...rest } = a
      resolved.push({ ...rest, box: { x, y, width: right - x, height: bottom - y } })
    }
    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    return { png: Buffer.from(shot.data, 'base64'), resolved }
  } finally {
    cdp.close()
  }
}

/** Whether the source-level redaction holds on the current page. */
export async function smoothVerifyRedaction(port: number): Promise<boolean> {
  const cdp = await connectPage(port)
  try {
    return await evalRetry<boolean>(cdp, 'window.__gp.verify()')
  } finally {
    cdp.close()
  }
}

// ------------------------------------------------------------------ logs

async function readLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, 'utf8').catch(() => '')
  const out: T[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as T)
    } catch {}
  }
  return out
}

export async function readSmoothLogs(sdir: string): Promise<{ frames: RawFrame[]; actions: ActionSpan[] }> {
  const base = path.join(sdir, SMOOTH_DIR)
  const frames = (await readLines<RawFrame>(path.join(base, FRAMES_LOG))).filter((f) => typeof f.t === 'number' && /^raw\/\d+\.jpg$/.test(f.file))
  const actions = (await readLines<ActionSpan>(path.join(base, ACTIONS_LOG))).filter((a) => typeof a.start === 'number' && typeof a.end === 'number')
  frames.sort((a, b) => a.t - b.t)
  actions.sort((a, b) => a.start - b.start)
  return { frames: frames.map((f) => ({ ...f, file: `${SMOOTH_DIR}/${f.file}` })), actions }
}

// ------------------------------------------------------------------ timeline (pure)

export type PlanEntry = { file: string; ticks: number }
export type PlanLabel = { text: string; from: number; to: number }
export type SmoothPlan = { entries: PlanEntry[]; labels: PlanLabel[]; totalMs: number; tickMs: number }

/** Sorted, merged [a, b) intervals. */
export function mergeWindows(windows: readonly [number, number][]): [number, number][] {
  const sorted = windows.filter(([a, b]) => b > a).map(([a, b]) => [a, b] as [number, number]).sort((p, q) => p[0] - q[0])
  const out: [number, number][] = []
  for (const w of sorted) {
    const last = out[out.length - 1]
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1])
    else out.push(w)
  }
  return out
}

/**
 * The GIF's pictures at a steady `fps`. Real time is kept from the start and around each
 * action (LEAD_MS before, TAIL_MS after) and sampled every tick from the latest stored frame;
 * everything between is cut. Each hold (a snap) is spliced in at its moment for its `ms`, and
 * its label stays in the caption LABEL_TAIL_MS longer, or until the next label. Consecutive ticks of one picture merge.
 */
export function smoothPlan(o: {
  frames: readonly RawFrame[]
  actions: readonly ActionSpan[]
  holds: readonly Hold[]
  startedAt: number
  endedAt: number
  fps?: number
}): SmoothPlan {
  const fps = o.fps ?? SMOOTH_FPS
  const tick = 1000 / fps
  const frames = o.frames
  const first = frames[0]?.t ?? o.startedAt
  const lastT = Math.max(o.endedAt, frames[frames.length - 1]?.t ?? 0)
  const windows = mergeWindows([
    [first, first + START_KEEP_MS],
    ...o.actions.map((a) => [a.start - LEAD_MS, a.end + TAIL_MS] as [number, number]),
  ]).map(([a, b]) => [Math.max(a, first), Math.min(b, lastT)] as [number, number]).filter(([a, b]) => b > a)

  type Item = { at: number; hold?: Hold }
  const items: Item[] = []
  for (const [a, b] of windows) for (let t = a; t < b; t += tick) items.push({ at: t })
  for (const h of o.holds) items.push({ at: h.t, hold: h })
  // Holds go before a tick at the same moment, so the still leads into the motion after it.
  items.sort((p, q) => p.at - q.at || (p.hold ? -1 : 0) - (q.hold ? -1 : 0))

  const entries: PlanEntry[] = []
  const labels: PlanLabel[] = []
  let k = 0
  let ticks = 0
  const push = (file: string, n: number) => {
    const last = entries[entries.length - 1]
    if (last && last.file === file) last.ticks += n
    else entries.push({ file, ticks: n })
    ticks += n
  }
  for (const it of items) {
    if (it.hold) {
      const n = Math.max(1, Math.round((it.hold.ms ?? HOLD_MS) / tick))
      const from = ticks * tick
      push(it.hold.file, n)
      if (it.hold.label) {
        const open = labels[labels.length - 1]
        if (open) open.to = Math.min(open.to, from)
        labels.push({ text: it.hold.label, from, to: ticks * tick + LABEL_TAIL_MS })
      }
      continue
    }
    while (k + 1 < frames.length && frames[k + 1].t <= it.at) k++
    if (frames.length) push(frames[k].file, 1)
  }
  if (entries.length) push(entries[entries.length - 1].file, Math.max(1, Math.round(LAST_HOLD_MS / tick)))
  const totalMs = Math.round(ticks * tick)
  for (const l of labels) l.to = Math.min(l.to, totalMs)
  return { entries, labels, totalMs, tickMs: tick }
}

/** The ffconcat list for a plan (paths relative to the session folder). */
export function smoothConcat(plan: SmoothPlan): string {
  const lines = ['ffconcat version 1.0']
  const rate = `option framerate ${1000 / plan.tickMs}`
  for (const e of plan.entries) lines.push(`file '${e.file}'`, rate, `duration ${((e.ticks * plan.tickMs) / 1000).toFixed(3)}`)
  // The concat demuxer drops the last entry's duration; repeat the final picture.
  const last = plan.entries[plan.entries.length - 1]
  if (last) lines.push(`file '${last.file}'`, rate)
  return lines.join('\n') + '\n'
}

/**
 * The filter script: steady fps, scaled to `width` (lanczos), an optional caption bar with
 * each label shown during its window, then one palette for the clip and error-diffusion
 * dithering that only re-dithers changed rectangles (static UI stays identical, files small).
 */
export function smoothFilter(o: {
  fps: number
  frameCount: number
  width: number
  height: number
  captions: { file: string; from: number; to: number; fontOption?: string }[] | null
  layout: { fontSize: number; bar: number; pad: number }
  barColor: string
  textColor: string
  boxes?: string[]
}): string {
  // Image timestamps use the plan's tick rate. Clone at EOF before trimming so even a
  // single final still lasts for every planned tick, without adding a sentinel frame.
  // Privacy boxes are in source pixels and must cover those pixels before scaling.
  const parts = [
    ...(o.boxes ?? []), `fps=${o.fps}:start_time=0`,
    'tpad=stop_mode=clone:stop=-1', `trim=end_frame=${o.frameCount}`,
    `scale=${o.width}:${o.height}:flags=lanczos`, 'setsar=1',
  ]
  if (o.captions) {
    const { fontSize, bar, pad } = o.layout
    parts.push(`pad=iw:ih+${bar}:0:0:color=${o.barColor}`)
    for (const c of o.captions) {
      parts.push(
        `drawtext=textfile=${c.file}:expansion=none:fontsize=${fontSize}${c.fontOption ?? ''}:fontcolor=${o.textColor}:x=${pad}:y_align=font:y=h-${bar}+(${bar}-lh)/2:enable='between(t,${(c.from / 1000).toFixed(3)},${((c.to - 1) / 1000).toFixed(3)})'`
      )
    }
  }
  parts.push('format=rgb24')
  return `[0:v]${parts.join(',')},split[a][b];\n[a]palettegen=stats_mode=full:max_colors=256[p];\n[b][p]paletteuse=dither=sierra2_4a:diff_mode=rectangle[v]\n`
}

/**
 * Fixed-region redactions from `start`, painted opaque on every frame of the stream (ffmpeg
 * drawbox, viewport pixels, before scaling). The page overlay also draws them, but a page's
 * top-layer dialog can sit above any element, so the privacy mask is applied after capture.
 */
export function boxFilters(annotations: readonly Annotation[]): string[] {
  const r = (n: number) => Math.round(n)
  return annotations
    .filter((a) => a.kind === 'redact' && a.box)
    .map(({ box }) => `drawbox=x=${r(box!.x) - 1}:y=${r(box!.y) - 1}:w=${r(box!.width) + 2}:h=${r(box!.height) + 2}:color=0x3a3e46@1:t=fill`)
}

/** One pass: the concat list in, the GIF out, filters from a script file. */
export function smoothGifArgs(o: { list: string; script: string; output: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', o.list,
    '-/filter_complex', o.script, '-map', '[v]',
    '-fps_mode', 'passthrough', '-final_delay', String(Math.round(100 / SMOOTH_FPS)),
    '-loop', '0', '-f', 'gif', o.output,
  ]
}
