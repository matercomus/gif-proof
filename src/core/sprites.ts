// Internal to the proof store: the cursor arrow and click-ring images `finish` overlays, drawn
// in code (anti-aliased by 4x4 supersampling) and written as RGBA PNGs with node:zlib, so the
// plugin ships no image files and needs nothing beyond ffmpeg.

import { crc32, deflateSync } from 'node:zlib'
import { RING_STAGES } from './timeline.ts'

/** Encodes RGBA pixels (row-major, 4 bytes each) as a PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter: none
    Buffer.from(rgba.buffer, rgba.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

type Rgb = [number, number, number]

/**
 * Rasterises a picture: `paint(x, y)` answers the colour at a point, or null for transparent.
 * Each pixel averages 16 samples, so edges are smooth on any background.
 */
function raster(width: number, height: number, paint: (x: number, y: number) => { c: Rgb; a: number } | null): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const n = 4
  for (let py = 0; py < height; py++) {
    for (let px = 0; px < width; px++) {
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let sy = 0; sy < n; sy++) {
        for (let sx = 0; sx < n; sx++) {
          const hit = paint(px + (sx + 0.5) / n, py + (sy + 0.5) / n)
          if (!hit) continue
          r += hit.c[0] * hit.a
          g += hit.c[1] * hit.a
          b += hit.c[2] * hit.a
          a += hit.a
        }
      }
      const i = (py * width + px) * 4
      if (a > 0) {
        out[i] = Math.round(r / a)
        out[i + 1] = Math.round(g / a)
        out[i + 2] = Math.round(b / a)
        out[i + 3] = Math.round((a / (n * n)) * 255)
      }
    }
  }
  return out
}

/** The classic arrow, tip at (0, 0), 20 units tall. */
const ARROW: [number, number][] = [
  [0, 0],
  [0, 16.5],
  [4.2, 12.6],
  [7.1, 19.4],
  [9.9, 18.2],
  [7.0, 11.6],
  [12.3, 11.6],
]

function inside(poly: readonly [number, number][], x: number, y: number): boolean {
  let hit = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit
  }
  return hit
}

function edgeDistance(poly: readonly [number, number][], x: number, y: number): number {
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[j]
    const [bx, by] = poly[i]
    const dx = bx - ax
    const dy = by - ay
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)))
  }
  return best
}

const DARK: Rgb = [17, 19, 24]
const WHITE: Rgb = [255, 255, 255]
const RING: Rgb = [37, 99, 235]

/** Cursor height in pixels for an output width: about 24 px on a 960 px GIF. */
export function cursorHeight(width: number): number {
  return Math.max(16, Math.min(48, Math.round(width / 40)))
}

/** A dark arrow with a white outline, readable on light and dark pages; tip at `tip`. */
export function cursorSprite(height: number): { png: Buffer; width: number; height: number; tip: { x: number; y: number } } {
  const s = height / 20
  const outline = Math.max(1.2, height / 16)
  const pad = Math.ceil(outline) + 1
  const poly = ARROW.map(([x, y]) => [x * s + pad, y * s + pad] as [number, number])
  const w = Math.ceil(12.3 * s) + pad * 2
  const h = Math.ceil(19.4 * s) + pad * 2
  const px = raster(w, h, (x, y) => {
    if (inside(poly, x, y)) return { c: DARK, a: 1 }
    return edgeDistance(poly, x, y) <= outline ? { c: WHITE, a: 1 } : null
  })
  return { png: encodePng(w, h, px), width: w, height: h, tip: { x: pad, y: pad } }
}

/**
 * The click ring's stages: it grows from a dot to full size while fading out. Each stage is
 * a square PNG of the same size with the ring centred, so one offset places all of them.
 */
export function ringSprites(width: number): { pngs: Buffer[]; size: number; center: number } {
  const rMax = Math.max(10, Math.round(width / 44))
  const thick = Math.max(2, rMax / 7)
  const size = Math.ceil((rMax + thick + 2) * 2)
  const c = size / 2
  const pngs: Buffer[] = []
  for (let s = 0; s < RING_STAGES; s++) {
    const p = (s + 1) / RING_STAGES
    const r = rMax * (0.35 + 0.65 * (1 - (1 - p) * (1 - p)))
    const alpha = 1 - 0.75 * p
    pngs.push(
      encodePng(
        size,
        size,
        raster(size, size, (x, y) => {
          const d = Math.abs(Math.hypot(x - c, y - c) - r)
          if (d <= thick / 2) return { c: RING, a: alpha }
          if (d <= thick / 2 + 1) return { c: WHITE, a: alpha * 0.9 }
          return null
        })
      )
    )
  }
  return { pngs, size, center: Math.floor(c) }
}
