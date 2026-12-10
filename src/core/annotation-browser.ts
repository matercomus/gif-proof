import { randomBytes } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Annotation, Box } from './annotations.ts'
import { renderAnnotations } from './annotation-render.ts'
import type { CaptureEnv } from './capture.ts'
import { pngSize } from './ffmpeg.ts'

interface Plan {
  key: string
  colors: number[][]
  targets: { selector: string; redact: boolean }[]
}
interface Snapshot {
  width: number
  height: number
  boxes: Box[]
  marker?: { x: number; y: number; columns: number; rows: number; cell: number }
}

// Serialized into Orca's page context; must be self-contained. Conceal sensitive DOM before
// requesting a screenshot, not just after calculating a rectangle. The marker is inside the
// redaction rectangle and is mosaicked along with it. A changed page invalidates the marker.
function preparePage(plan: Plan): Snapshot | { busy: true } {
  const page = window as unknown as Record<string, unknown>
  const leaseKey = '__orcaGifProofAnnotationLease'
  const prior = page[leaseKey] as { expires: number; cleanup: () => void } | undefined
  if (prior && prior.expires > Date.now()) return { busy: true }
  prior?.cleanup()
  const expires = Date.now() + 90_000
  let timer = 0
  const originals = new Map<ElementCSSInlineStyle, Map<string, [string, string, string]>>()
  const marked: Element[] = []
  const initiallyNoStyle = new Set<Element>()
  const attribute = `data-${plan.key}`
  let marker: HTMLDivElement | undefined
  let guard: HTMLStyleElement | undefined
  let observer: MutationObserver | undefined
  let raf = 0
  let valid = true
  let cleaned = false
  let guardRules: string[] = []
  const events = ['scroll', 'resize', 'focusin', 'focusout', 'input', 'change', 'pointerover', 'pointerout']
  function invalidate() {
    valid = false
    cleanup()
  }
  function cleanup() {
    if (cleaned) return
    cleaned = true
    window.clearTimeout(timer)
    window.removeEventListener('pagehide', cleanup)
    observer?.disconnect()
    cancelAnimationFrame(raf)
    for (const event of events) window.removeEventListener(event, invalidate, true)
    marker?.remove()
    guard?.remove()
    for (const el of marked) el.removeAttribute(attribute)
    for (const [el, properties] of originals) {
      for (const [property, [value, priority, applied]] of properties) {
        // Do not overwrite a change the application made while the capture was in flight.
        if (el.style.getPropertyValue(property) !== applied || el.style.getPropertyPriority(property) !== 'important') continue
        if (value) el.style.setProperty(property, value, priority)
        else el.style.removeProperty(property)
      }
    }
    for (const el of initiallyNoStyle) if (el.getAttribute('style') === '') el.removeAttribute('style')
    delete page[plan.key]
    if (page[leaseKey] === lease) delete page[leaseKey]
  }
  const lease = { expires, cleanup }
  const supportsViewTransition = CSS.supports('selector(:active-view-transition)')
  function hasTopLayer() {
    return document.fullscreenElement || document.querySelector(':modal, :popover-open') ||
      (supportsViewTransition && document.documentElement.matches(':active-view-transition'))
  }
  function force(el: Element, property: string, value: string) {
    if (!(el instanceof HTMLElement || el instanceof SVGElement)) throw new Error('Unsupported selector redaction element')
    let properties = originals.get(el)
    if (!properties) {
      if (!el.hasAttribute('style')) initiallyNoStyle.add(el)
      originals.set(el, properties = new Map())
    }
    const original = properties.get(property) ?? [el.style.getPropertyValue(property), el.style.getPropertyPriority(property), value]
    el.style.setProperty(property, value, 'important')
    properties.set(property, [original[0], original[1], el.style.getPropertyValue(property)])
  }
  function matches() {
    return plan.targets.map(({ selector }) => {
      const elements = Array.from(document.querySelectorAll(selector)).filter(el => el !== guard && el !== marker && !marker?.contains(el))
      if (!elements.length) throw new Error('Annotation selector did not match')
      return elements
    })
  }
  function geometry(groups: Element[][]): Snapshot {
    if (window.visualViewport && (window.visualViewport.scale !== 1 || window.visualViewport.offsetLeft !== 0 || window.visualViewport.offsetTop !== 0)) {
      throw new Error('Unsupported zoomed visual viewport')
    }
    const width = window.innerWidth, height = window.innerHeight
    const boxes = groups.map(elements => {
      const rects = elements.map(el => el.getBoundingClientRect())
      const x = Math.max(0, Math.min(...rects.map(r => r.left)))
      const y = Math.max(0, Math.min(...rects.map(r => r.top)))
      const right = Math.min(width, Math.max(...rects.map(r => r.right)))
      const bottom = Math.min(height, Math.max(...rects.map(r => r.bottom)))
      if (!(right > x && bottom > y)) throw new Error('Annotation selector has no visible rectangle')
      return { x, y, width: right - x, height: bottom - y }
    })
    return { width, height, boxes }
  }
  try {
    const groups = matches()
    const redactions = groups.flatMap((elements, i) => plan.targets[i].redact ? elements : [])
    if (redactions.length) {
      if (hasTopLayer()) throw new Error('Selector redaction cannot capture a top-layer page')
      for (const el of new Set(redactions)) {
        if (el === document.documentElement || getComputedStyle(el).display === 'contents') throw new Error('Unsupported selector redaction element')
        el.setAttribute(attribute, '')
        marked.push(el)
        // Opacity groups the subtree without changing focus or pointer hit-testing. Pin
        // its display mode so a CSS-only change cannot turn it into display:contents.
        force(el, 'transition-property', 'none')
        force(el, 'display', getComputedStyle(el).display)
        force(el, 'opacity', '0')
      }
    }
    const initial = geometry(groups)
    if (redactions.length) {
      // Fit a separated random-color grid within one redaction. Larger boxes get more,
      // larger cells; require at least eight cells (48 bits of independent nonce).
      for (const box of initial.boxes.filter((_, i) => plan.targets[i].redact)) {
        const width = Math.floor(box.x + box.width) - Math.ceil(box.x)
        const height = Math.floor(box.y + box.height) - Math.ceil(box.y)
        for (const cell of [8, 6, 4]) {
          const columns = Math.min(8, Math.floor(width / cell))
          const rows = Math.min(Math.floor(16 / Math.max(columns, 1)), Math.floor(height / cell))
          if (columns * rows < 8 || columns < 1 || rows < 1) continue
          if (!initial.marker || columns * rows > initial.marker.columns * initial.marker.rows ||
              (columns * rows === initial.marker.columns * initial.marker.rows && cell > initial.marker.cell)) {
            initial.marker = { x: Math.ceil(box.x), y: Math.ceil(box.y), columns, rows, cell }
          }
        }
      }
      if (!initial.marker) throw new Error('Selector redaction needs a visible verification rectangle')
      const { x, y, columns, rows, cell } = initial.marker
      marker = document.createElement('div')
      marker.id = plan.key
      marker.style.cssText = `all:initial;position:fixed!important;left:${x}px!important;top:${y}px!important;width:${columns * cell}px!important;height:${rows * cell}px!important;display:grid;grid-template-columns:repeat(${columns},${cell}px)!important;grid-template-rows:repeat(${rows},${cell}px)!important;z-index:2147483647!important;pointer-events:none!important;`
      for (const color of plan.colors.slice(0, columns * rows)) {
        const element = document.createElement('div')
        element.style.cssText = `all:initial!important;display:block!important;pointer-events:none!important;width:${cell}px!important;height:${cell}px!important;background:rgb(${color.join(',')})!important;`
        marker.append(element)
      }
      document.documentElement.append(marker)
      // A paint-time guard covers selector membership changes without DOM mutations, e.g.
      // :hover and CSSOM changes. Inline opacity protects all the originally selected subtrees.
      guard = document.createElement('style')
      guard.id = plan.key + '-guard'
      // Nested :has() and :scope can change meaning when embedded into the guard.
      // Refuse these for private selectors rather than relying on forgiving CSS parsing.
      if (plan.targets.some(t => t.redact && /:(has|scope)\s*(?:\(|\b)/i.test(t.selector))) throw new Error('Unsupported selector redaction guard')
      const rules = plan.targets.filter(t => t.redact).map(({ selector }) =>
        `:root:has(:is(${selector}):not([${attribute}], #${plan.key}, #${plan.key} *, #${plan.key}-guard)) > #${plan.key}, :root:is(${selector}):not([${attribute}]) > #${plan.key} { display:none!important; }`
      )
      // A top-layer surface or a view-transition snapshot can bypass ordinary subtree
      // painting. Hide the marker at paint time as well as checking during evaluation.
      rules.push(`:root:has(:modal, :popover-open) > #${plan.key}, :root:has(:fullscreen) > #${plan.key}, :root:fullscreen > #${plan.key} { display:none!important; }`)
      if (supportsViewTransition) rules.push(`:root:active-view-transition > #${plan.key} { display:none!important; }`)
      guard.textContent = rules.join('\n')
      document.documentElement.append(guard)
      if (!guard.sheet || guard.sheet.cssRules.length !== rules.length) throw new Error('Cannot install selector redaction guard')
      guardRules = Array.from(guard.sheet.cssRules, rule => rule.cssText)
    }
    function verify() {
      if (!valid || cleaned || Date.now() >= expires) throw new Error('Page changed during annotation capture')
      const current = matches()
      if (current.some((group, i) => group.length !== groups[i].length || group.some((el, j) => el !== groups[i][j]))) throw new Error('Annotation selector changed')
      if (redactions.some(el => {
        const style = getComputedStyle(el)
        return style.opacity !== '0' || style.display === 'contents'
      }) || (redactions.length > 0 && hasTopLayer())) throw new Error('Selector redaction no longer concealed')
      const actual = geometry(current)
      if (JSON.stringify(actual) !== JSON.stringify({ width: initial.width, height: initial.height, boxes: initial.boxes })) throw new Error('Annotation geometry changed')
      if (guard && (!guard.isConnected || !guard.sheet || guard.sheet.disabled || JSON.stringify(Array.from(guard.sheet.cssRules, rule => rule.cssText)) !== JSON.stringify(guardRules))) throw new Error('Selector redaction guard changed')
      if (marker && (!marker.isConnected || getComputedStyle(marker).display === 'none')) throw new Error('Selector redaction marker hidden')
      return initial
    }
    verify()
    if (redactions.length) {
      observer = new MutationObserver(invalidate)
      observer.observe(document.documentElement, { attributes: true, childList: true, characterData: true, subtree: true })
      for (const event of events) window.addEventListener(event, invalidate, true)
    }
    function monitor() {
      try { verify() } catch { invalidate(); return }
      raf = requestAnimationFrame(monitor)
    }
    if (plan.targets.length) raf = requestAnimationFrame(monitor)
    page[leaseKey] = lease
    window.addEventListener('pagehide', cleanup, { once: true })
    timer = window.setTimeout(cleanup, 90_000)
    page[plan.key] = { verify, cleanup }
    return initial
  } catch (error) {
    cleanup()
    throw error
  }
}

async function orca(env: CaptureEnv, args: string[]) {
  const response = await env.run(env.orcaBin, [...args, '--worktree', `path:${env.root}`, '--json'], { cwd: env.root, timeoutMs: 30_000 })
  let reply: { ok?: boolean; result?: Record<string, unknown> }
  try { reply = JSON.parse(response.stdout) } catch { throw new Error(`Invalid Orca ${args[0]} reply during annotation capture`) }
  if (response.code !== 0 || !reply?.ok || !reply.result) throw new Error(`Orca ${args[0]} failed during annotation capture`)
  return reply.result
}

async function activePage(env: CaptureEnv): Promise<string> {
  if (env.page) return env.page
  const result = await orca(env, ['tab', 'current'])
  const page = (result.tab as { browserPageId?: unknown } | undefined)?.browserPageId
  if (typeof page !== 'string' || !page) throw new Error('No active browser page for annotation capture')
  return page
}

async function evaluate(env: CaptureEnv, page: string, expression: string) {
  const result = await orca(env, ['eval', '--page', page, '--expression', expression])
  const value = result.value ?? result.result ?? result
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { throw new Error('Invalid Orca eval result during annotation capture') }
}

function scaledBox(box: Box, snapshot: Snapshot, size: { width: number; height: number }): Box {
  const sx = size.width / snapshot.width, sy = size.height / snapshot.height
  const x = Math.floor(box.x * sx), y = Math.floor(box.y * sy)
  return { x, y, width: Math.ceil((box.x + box.width) * sx) - x, height: Math.ceil((box.y + box.height) * sy) - y }
}

async function verifyMarker(env: CaptureEnv, file: string, dir: string, plan: Plan, snapshot: Snapshot, size: { width: number; height: number }) {
  const marker = snapshot.marker
  if (!marker || ![marker.x, marker.y, marker.columns, marker.rows, marker.cell].every(Number.isInteger) ||
      marker.columns < 1 || marker.rows < 1 || marker.columns * marker.rows < 8 ||
      marker.columns * marker.rows > plan.colors.length || ![4, 6, 8].includes(marker.cell)) throw new Error('Selector redaction marker missing')
  if (!snapshot.boxes.some((box, i) => plan.targets[i].redact && marker.x >= box.x && marker.y >= box.y &&
      marker.x + marker.columns * marker.cell <= box.x + box.width && marker.y + marker.rows * marker.cell <= box.y + box.height)) {
    throw new Error('Selector redaction marker outside redaction')
  }
  const raw = path.join(dir, 'marker.rgb')
  const result = await env.run(env.ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw], { cwd: dir, timeoutMs: 30_000 })
  if (result.code !== 0) throw new Error('Could not decode screenshot to verify selector redaction')
  const bytes = await readFile(raw)
  if (bytes.length !== size.width * size.height * 3) throw new Error('Unexpected screenshot pixel data')
  const sx = size.width / snapshot.width, sy = size.height / snapshot.height
  for (let i = 0; i < marker.columns * marker.rows; i++) {
    const left = (marker.x + (i % marker.columns) * marker.cell) * sx
    const top = (marker.y + Math.floor(i / marker.columns) * marker.cell) * sy
    // Average the inner half of each cell; compositing and noninteger DPR can alter
    // individual pixels. Separated palette channels make the accepted bands disjoint.
    const x0 = Math.floor(left + marker.cell * sx / 4), x1 = Math.ceil(left + marker.cell * sx * 3 / 4)
    const y0 = Math.floor(top + marker.cell * sy / 4), y1 = Math.ceil(top + marker.cell * sy * 3 / 4)
    if (x0 < 0 || y0 < 0 || x1 > size.width || y1 > size.height || x1 <= x0 || y1 <= y0) throw new Error('Invalid selector redaction marker pixels')
    const sums = [0, 0, 0]
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const offset = (y * size.width + x) * 3
        for (let channel = 0; channel < 3; channel++) sums[channel] += bytes[offset + channel]
      }
    }
    const count = (x1 - x0) * (y1 - y0)
    if (plan.colors[i].some((channel, j) => Math.abs(sums[j] / count - channel) > 18)) throw new Error('Screenshot does not contain the selector redaction marker')
  }
}

/** A fresh browser-only capture; returns the instant the screenshot was acquired, after
 * the page lease was acquired and before copying, verification, rendering and cleanup. */
export async function captureAnnotatedBrowser(
  env: CaptureEnv,
  dest: string,
  annotations: Annotation[],
  now = Date.now,
  acquired?: (at: number) => Promise<void>,
): Promise<number> {
  const dir = await mkdtemp(path.join(path.dirname(dest), '.annotation-'))
  try {
    const frame = path.join(dir, 'frame.png')
    const targets = annotations.flatMap(a => a.selector === undefined ? [] : [{ selector: a.selector, redact: a.kind === 'redact' }])
    const entropy = randomBytes(48)
    const plan: Plan = { key: `gifproof-${randomBytes(16).toString('hex')}`, colors: Array.from({ length: 16 }, (_, i) => Array.from(entropy.subarray(i * 3, i * 3 + 3), channel => 32 + (channel % 4) * 64)), targets }
    const page = await activePage(env)
    const state = `window[${JSON.stringify(plan.key)}]`
    let snapshot: Snapshot
    let resolved: Annotation[]
    let capturedAt: number
    try {
      // A lease in the pinned document serializes independent CLI processes without
      // stale filesystem locks. Abandoned leases expire and restore the DOM.
      const deadline = Date.now() + 95_000
      while (true) {
        const candidate = await evaluate(env, page, `(${preparePage.toString()})(${JSON.stringify(plan)})`) as Snapshot | { busy: true }
        if (!candidate || typeof candidate !== 'object' || !('busy' in candidate)) {
          snapshot = candidate
          break
        }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for another annotation capture')
        await delay(250)
      }
      if (!snapshot || !Number.isInteger(snapshot.width) || snapshot.width <= 0 || !Number.isInteger(snapshot.height) || snapshot.height <= 0 ||
          !Array.isArray(snapshot.boxes) || snapshot.boxes.length !== targets.length ||
          snapshot.boxes.some(b => !b || ![b.x, b.y, b.width, b.height].every(Number.isFinite) || b.x < 0 || b.y < 0 || b.width <= 0 || b.height <= 0 || b.x + b.width > snapshot.width || b.y + b.height > snapshot.height)) {
        throw new Error('Invalid annotation geometry')
      }
      const shot = await orca(env, ['screenshot', '--page', page])
      capturedAt = now()
      const source = [shot.path, shot.file, shot.screenshotPath, shot.filePath].find((value): value is string => typeof value === 'string')
      if (!source) throw new Error('Orca screenshot returned no file')
      try {
        await copyFile(source, frame)
      } finally {
        await rm(source, { force: true })
      }
      const size = pngSize(await readFile(frame))
      if (!size || !size.width || !size.height) throw new Error('Invalid annotation screenshot')
      if (targets.some(t => t.redact)) await verifyMarker(env, frame, dir, plan, snapshot, size)
      if (await activePage(env) !== page) throw new Error('Active browser tab changed during annotation capture')
      const after = await evaluate(env, page, `${state}?.verify()`)
      if (JSON.stringify(after) !== JSON.stringify(snapshot)) throw new Error('Page changed during annotation capture')
      let index = 0
      resolved = annotations.map(({ selector, ...annotation }) => selector === undefined ? annotation : { ...annotation, box: scaledBox(snapshot.boxes[index++], snapshot, size) })
    } finally {
      // Once the screenshot is verified, restore the page before potentially slow rendering.
      if (await evaluate(env, page, `(${state}?.cleanup(), true)`) !== true) throw new Error('Could not restore browser annotation state')
    }
    await acquired?.(capturedAt)
    await renderAnnotations(env, frame, resolved, { discardSource: true })
    await rename(frame, dest)
    return capturedAt
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
