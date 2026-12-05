export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface Annotation {
  kind: 'highlight' | 'outline' | 'badge' | 'text' | 'redact'
  style?: 'marker' | 'spotlight'
  color?: string
  progress?: number
  selector?: string
  box?: Box
  step?: number
  text?: string
  position?: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Validate before capture, including unknown fields so misspelled privacy rules fail closed. */
export function parseAnnotations(value: unknown): Annotation[] {
  const items = Array.isArray(value) ? value : [value]
  if (!items.length || items.length > 32) throw new Error('Provide between 1 and 32 annotations')
  return items.map((item, index) => {
    function invalid(reason: string): never {
      throw new Error(`Annotation ${index + 1}: ${reason}`)
    }
    if (!isRecord(item)) return invalid('expected an object')
    const { kind, box, selector, step, text, position, progress } = item
    if (kind !== 'highlight' && kind !== 'outline' && kind !== 'redact' && kind !== 'badge' && kind !== 'text') {
      return invalid('kind must be highlight, outline, badge, text or redact')
    }
    const allowed = ['kind', 'box', 'selector']
    if (kind === 'highlight') allowed.push('style', 'color', 'progress')
    if (kind === 'badge') allowed.push('step')
    if (kind === 'text') allowed.push('text', 'position')
    if (Object.keys(item).some(key => !allowed.includes(key))) return invalid('unexpected field for this kind')
    if (selector !== undefined && box !== undefined) return invalid('choose a selector or a box')
    if (kind !== 'text' && selector === undefined && box === undefined) return invalid('a selector or box is required')
    const out: Annotation = { kind }
    if (kind === 'highlight') {
      if (item.style !== undefined) {
        if (item.style !== 'marker' && item.style !== 'spotlight') return invalid('style must be marker or spotlight')
        out.style = item.style
      }
      if (item.color !== undefined) {
        if (item.style === 'spotlight' || typeof item.color !== 'string' || !/^#[\da-f]{6}$/i.test(item.color)) {
          return invalid('marker color must be a #RRGGBB value')
        }
        out.color = item.color
      }
      if (progress !== undefined) {
        if (item.style === 'spotlight' || typeof progress !== 'number' || !Number.isFinite(progress) || progress < 0 || progress > 1) {
          return invalid('marker progress must be between 0 and 1')
        }
        out.progress = progress
      }
    }
    if (selector !== undefined) {
      if (typeof selector !== 'string' || !selector.trim()) return invalid('expected a nonempty CSS selector')
      out.selector = selector
    }
    if (box !== undefined) {
      if (!isRecord(box)) return invalid('box needs x, y, width and height in pixels')
      const { x, y, width, height } = box
      if (Object.keys(box).length !== 4 || typeof x !== 'number' || typeof y !== 'number' ||
          typeof width !== 'number' || typeof height !== 'number' || ![x, y, width, height].every(Number.isFinite) ||
          width <= 0 || height <= 0) return invalid('box needs finite coordinates and positive dimensions')
      out.box = { x, y, width, height }
    }
    if (kind === 'badge') {
      if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 1 || step > 999) return invalid('step must be 1–999')
      out.step = step
    }
    if (kind === 'text') {
      if (typeof text !== 'string' || !text.trim() || text.length > 200 || /[\u0000-\u001f\u007f]/u.test(text)) {
        return invalid('text needs 1–200 printable characters on one line')
      }
      out.text = text
      if (position !== undefined) {
        if (position !== 'top-left' && position !== 'top-right' && position !== 'bottom-left' && position !== 'bottom-right') {
          return invalid('position must name a corner such as top-left')
        }
        out.position = position
      }
    }
    return out
  })
}
