// Internal to smooth recording: the script installed in every page of the recording browser.
// It draws the cursor (an eased glide between targets, a ripple on clicks), scrolls smoothly,
// and keeps start-level annotations on screen as overlays that follow their elements every
// animation frame. A redaction also hides its element at the source (opacity 0 from a
// stylesheet adopted before the first paint), so no captured frame ever holds those pixels;
// the mosaic overlay only shows where the hidden content is.
//
// Everything lives in a closed shadow root on a fixed, click-through host, so page CSS cannot
// restyle it and it never takes a click. Style is set through the CSSOM, which page Content
// Security Policies allow.

import type { Annotation } from './annotations.ts'

/** The page-side API, installed as `window.__gp`. Written as a function so tests can run it. */
function install(annotations: Annotation[]) {
  type Rect = { x: number; y: number; width: number; height: number }
  const w = window as unknown as Record<string, unknown>
  if (w.__gp) return
  const doc = document
  // Source-level redaction: in place before any element paints.
  const redactSelectors = annotations.filter((a) => a.kind === 'redact' && a.selector).map((a) => a.selector as string)
  let sheetOk = true
  if (redactSelectors.length) {
    try {
      const sheet = new CSSStyleSheet()
      for (const sel of redactSelectors) {
        doc.querySelector(sel) // throws on an invalid selector
        sheet.insertRule(`${sel}{opacity:0 !important}`)
      }
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]
    } catch {
      sheetOk = false
    }
  }

  let host: HTMLElement | null = null
  let root: ShadowRoot | null = null
  let cursor: HTMLElement | null = null
  let layer: HTMLElement | null = null
  let saved: { x: number; y: number } | null = null
  try {
    saved = JSON.parse(sessionStorage.getItem('__gpCursor') || 'null')
  } catch {}
  let x = saved?.x ?? Math.round(innerWidth * 0.5)
  let y = saved?.y ?? Math.round(innerHeight * 0.62)

  const ensure = () => {
    if (host?.isConnected) return true
    const parent = doc.documentElement
    if (!parent) return false
    host = doc.createElement('gif-proof-overlay')
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict'
    root = host.attachShadow({ mode: 'closed' })
    layer = doc.createElement('div')
    layer.style.cssText = 'position:absolute;inset:0;overflow:hidden'
    cursor = doc.createElement('div')
    cursor.style.cssText = 'position:absolute;left:0;top:0;width:28px;height:28px;will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))'
    // A classic arrow: white fill, dark outline, tip at (3, 2).
    cursor.innerHTML = '<svg width="28" height="28" viewBox="0 0 28 28"><path d="M3 2 L3 22 L8.2 17.4 L11.6 25 L15.2 23.4 L11.9 16 L19 16 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>'
    root.append(layer, cursor)
    parent.append(host)
    draw()
    return true
  }
  const draw = () => {
    if (cursor) cursor.style.transform = `translate(${x - 3}px,${y - 2}px)`
  }
  const remember = () => {
    try {
      sessionStorage.setItem('__gpCursor', JSON.stringify({ x, y }))
    } catch {}
  }
  const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2)
  const frame = () => new Promise<number>((r) => requestAnimationFrame(r))

  const move = async (tx: number, ty: number, ms: number) => {
    ensure()
    const fx = x
    const fy = y
    const t0 = performance.now()
    // A slight arc reads as a hand moving, not a robot sliding.
    const bend = Math.min(60, Math.hypot(tx - fx, ty - fy) * 0.12)
    for (;;) {
      const u = Math.min(1, (performance.now() - t0) / Math.max(1, ms))
      const e = ease(u)
      const arc = Math.sin(Math.PI * e) * bend
      x = fx + (tx - fx) * e
      y = fy + (ty - fy) * e - arc
      draw()
      if (u >= 1) break
      await frame()
    }
    x = tx
    y = ty
    draw()
    remember()
  }

  const ripple = async (rx: number, ry: number) => {
    ensure()
    if (!root) return
    const ring = doc.createElement('div')
    ring.style.cssText = `position:absolute;left:${rx - 30}px;top:${ry - 30}px;width:60px;height:60px;border-radius:50%;border:3px solid rgba(37,99,235,.95);background:rgba(37,99,235,.22);box-sizing:border-box`
    root.insertBefore(ring, cursor)
    const press = cursor?.animate([{ transform: `translate(${x - 3}px,${y - 2}px) scale(1)` }, { transform: `translate(${x - 3}px,${y - 2}px) scale(.82)` }, { transform: `translate(${x - 3}px,${y - 2}px) scale(1)` }], { duration: 260, easing: 'ease-out' })
    await ring.animate([{ transform: 'scale(.25)', opacity: 1 }, { transform: 'scale(1.15)', opacity: 0 }], { duration: 560, easing: 'cubic-bezier(.2,.7,.3,1)' }).finished.catch(() => {})
    await press?.finished.catch(() => {})
    ring.remove()
  }

  const scroller = () => (doc.scrollingElement as HTMLElement | null) ?? doc.documentElement
  const scrollTo = async (top: number, ms: number) => {
    const el = scroller()
    const from = el.scrollTop
    const max = el.scrollHeight - el.clientHeight
    const to = Math.max(0, Math.min(max, top))
    // Smooth scrolling from page CSS would fight the per-frame positions.
    const prev = el.style.scrollBehavior
    el.style.scrollBehavior = 'auto'
    const t0 = performance.now()
    for (;;) {
      const u = Math.min(1, (performance.now() - t0) / Math.max(1, ms))
      el.scrollTop = from + (to - from) * ease(u)
      if (u >= 1) break
      await frame()
    }
    el.style.scrollBehavior = prev
    return { from, to }
  }

  // --------------------------------------------------------------- start-level overlays
  const visible = (r: DOMRect) => r.width > 0 && r.height > 0
  const rectsFor = (a: Annotation): Rect[] => {
    if (a.box) return [a.box]
    if (!a.selector) return [{ x: 0, y: 0, width: innerWidth, height: innerHeight }]
    try {
      const els = a.kind === 'redact' ? Array.from(doc.querySelectorAll(a.selector)) : [doc.querySelector(a.selector)].filter(Boolean)
      return els.map((el) => (el as Element).getBoundingClientRect()).filter(visible).map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }))
    } catch {
      return []
    }
  }
  const order = (a: Annotation) => (a.kind === 'highlight' && a.style === 'spotlight' ? 0 : a.kind === 'redact' ? 2 : a.kind === 'badge' || a.kind === 'text' ? 3 : 1)
  const overlays = [...annotations].sort((p, q) => order(p) - order(q))
  const pool: HTMLElement[][] = overlays.map(() => [])
  const styleFor = (a: Annotation, r: Rect, el: HTMLElement) => {
    const base = 'position:absolute;box-sizing:border-box;'
    if (a.kind === 'redact') {
      const pad = 2
      el.style.cssText = base + `left:${r.x - pad}px;top:${r.y - pad}px;width:${r.width + 2 * pad}px;height:${r.height + 2 * pad}px;background:repeating-conic-gradient(#2f3338 0 25%,#5b5f68 0 50%) 0 0/16px 16px`
    } else if (a.kind === 'outline') {
      el.style.cssText = base + `left:${r.x - 3}px;top:${r.y - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;border:3px solid #2563eb;border-radius:4px`
    } else if (a.kind === 'highlight' && a.style === 'spotlight') {
      el.style.cssText = base + `left:${r.x - 4}px;top:${r.y - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;border-radius:6px;box-shadow:0 0 0 200vmax rgba(0,0,0,.6)`
    } else if (a.kind === 'highlight') {
      const c = a.color ?? '#ffeb3b'
      el.style.cssText = base + `left:${r.x}px;top:${r.y}px;width:${r.width * (a.progress ?? 1)}px;height:${r.height}px;background:${c};opacity:.32;mix-blend-mode:multiply`
    } else {
      const text = a.kind === 'badge' ? String(a.step ?? '') : a.text ?? ''
      if (el.textContent !== text) el.textContent = text
      const pos = a.position ?? 'top-left'
      const right = pos.endsWith('right')
      const bottom = pos.startsWith('bottom')
      const colour = a.kind === 'badge' ? '#2563eb' : '#16181d'
      const shape = a.kind === 'badge' ? 'min-width:26px;height:26px;border-radius:13px;text-align:center;line-height:26px;padding:0 6px' : 'padding:6px 10px;border-radius:6px;max-width:60vw'
      const hx = right ? `left:${r.x + r.width - 8}px;transform:translateX(-100%)` : `left:${r.x + 8}px`
      const vy = bottom ? `top:${r.y + r.height - 8}px;translate:0 -100%` : `top:${r.y + 8}px`
      el.style.cssText = base + `${hx};${vy};${shape};background:${colour};color:#fff;font:600 15px/1.35 system-ui,-apple-system,"Segoe UI","Noto Sans","Noto Sans CJK SC",sans-serif;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,.3)`
    }
  }
  const paintOverlays = () => {
    if (!overlays.length || !ensure() || !layer) return
    overlays.forEach((a, i) => {
      const rects = rectsFor(a)
      const els = pool[i]
      while (els.length < rects.length) {
        const el = doc.createElement('div')
        layer!.append(el)
        els.push(el)
      }
      els.forEach((el, k) => {
        if (k < rects.length) {
          el.style.display = ''
          styleFor(a, rects[k], el)
        } else el.style.display = 'none'
      })
    })
  }
  const loop = () => {
    paintOverlays()
    requestAnimationFrame(loop)
  }
  if (overlays.length) requestAnimationFrame(loop)

  const boot = () => ensure()
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot, { once: true })
  else boot()

  w.__gp = {
    move,
    ripple,
    scrollTo,
    place: (px: number, py: number) => {
      x = px
      y = py
      ensure()
      draw()
      remember()
    },
    pos: () => ({ x, y }),
    /** Viewport rectangle of the first element matching `sel`, or null. */
    rect: (sel: string) => {
      const el = doc.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.left, y: r.top, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight }
    },
    scrollY: () => scroller().scrollTop,
    /** Whether the source-level redaction took: every redacted element must have opacity 0. */
    verify: () => sheetOk && redactSelectors.every((s) => Array.from(doc.querySelectorAll(s)).every((el) => getComputedStyle(el).opacity === '0')),
  }
}

/** The script source, with the session's start-level annotations baked in. */
export function pageScript(annotations: Annotation[] = []): string {
  return `(${install.toString()})(${JSON.stringify(annotations)});`
}
