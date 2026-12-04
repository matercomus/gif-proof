import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { parsePointerReply, POINTER_SCRIPT, pointerEvalArgs, thinPointer } from './pointer.ts'
import { cursorHeight, cursorSprite, encodePng, ringSprites } from './sprites.ts'
import { pngSize } from './ffmpeg.ts'
import { RING_STAGES } from './timeline.ts'
import type { PointerEvent } from './types.ts'

const reply = (body: unknown, wrap: 'string' | 'object' = 'string') =>
  JSON.stringify({ ok: true, result: { result: wrap === 'string' ? JSON.stringify(body) : body, origin: 'page' } })

test('the eval: one expression, scoped to the worktree, JSON out', () => {
  assert.deepEqual(pointerEvalArgs('/w'), ['eval', '--worktree', 'path:/w', '--json', '--expression', POINTER_SCRIPT])
  assert.match(POINTER_SCRIPT, /sessionStorage/)
  assert.match(POINTER_SCRIPT, /'input'/)
  assert.doesNotThrow(() => new Function(`return ${POINTER_SCRIPT.replace(/\(\)\)\(\)$/, '))')}`), 'it parses as JavaScript')
})

test('parse: the JSON string Orca returns, or the object; bad events skipped', () => {
  const body = { w: 971, h: 827, now: 5000, ev: [{ k: 'click', x: 343.4, y: 304.6, t: 4900 }, { k: 'key', x: 1, y: 1, t: 1 }, { k: 'move', x: 'a', y: 1, t: 1 }, null] }
  const want = [{ kind: 'click', x: 343, y: 305, at: 4900, viewport: { width: 971, height: 827 } }]
  assert.deepEqual(parsePointerReply(reply(body), 4950, 5050), want)
  assert.deepEqual(parsePointerReply(reply(body, 'object'), 4950, 5050), want)
  assert.deepEqual(parsePointerReply(reply({ ...body, ev: [] }), 0, 0), [])
  for (const bad of ['', 'nope', JSON.stringify({ ok: false, error: {} }), reply('"x"'), reply({ w: 1 }), JSON.stringify({ ok: true, result: { result: '{bad' } })]) {
    assert.equal(parsePointerReply(bad, 0, 0), null, bad)
  }
})

test('parse: a page clock off by more than call latency is moved onto ours', () => {
  const body = (now: number) => ({ w: 100, h: 100, now, ev: [{ k: 'click', x: 1, y: 1, t: now - 200 }] })
  // Our clock: sent 10_000, back 10_300, middle 10_150. The page says 70_150: 60 s ahead.
  assert.equal(parsePointerReply(reply(body(70_150)), 10_000, 10_300)![0].at, 9_950)
  // 80 ms apart is latency, left alone.
  assert.equal(parsePointerReply(reply(body(10_230)), 10_000, 10_300)![0].at, 10_030)
})

const e = (kind: PointerEvent['kind'], x: number, y: number, at: number): PointerEvent => ({ kind, x, y, at, viewport: { width: 1, height: 1 } })

test('thinning: clicks all kept; moves 250 ms and 3 px apart; scrolls 250 ms; one input per field per burst', () => {
  const out = thinPointer([
    e('move', 0, 0, 0),
    e('move', 50, 0, 100), // too soon
    e('move', 1, 1, 400), // moved under 3 px
    e('move', 80, 0, 500),
    e('click', 80, 0, 510),
    e('click', 80, 0, 520),
    e('scroll', 0, 0, 600),
    e('scroll', 0, 0, 700),
    e('input', 10, 10, 1000),
    e('input', 10, 10, 2500), // same burst: typing keeps it going
    e('input', 10, 10, 4000),
    e('input', 20, 10, 4100), // another field
    e('input', 10, 10, 7000), // a new burst
  ])
  assert.deepEqual(out.map((x) => `${x.kind}@${x.at}`), ['move@0', 'move@500', 'click@510', 'click@520', 'scroll@600', 'input@1000', 'input@4100', 'input@7000'])
  // Unsorted input is sorted, and thinning carries across drains.
  assert.deepEqual(thinPointer([e('move', 90, 0, 600), e('move', 200, 0, 900)], e('move', 80, 0, 500)).map((x) => x.at), [900])
  assert.deepEqual(thinPointer([e('click', 0, 0, 9), e('move', 0, 0, 1)]).map((x) => x.kind), ['move', 'click'])
})

function pngPixels(png: Buffer): { w: number; h: number; rgba: (x: number, y: number) => number[] } {
  const size = pngSize(png)!
  let off = 8
  const idat: Buffer[] = []
  while (off < png.length) {
    const len = png.readUInt32BE(off)
    const type = png.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len))
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = size.width * 4 + 1
  return { w: size.width, h: size.height, rgba: (x, y) => [...raw.subarray(y * stride + 1 + x * 4, y * stride + 5 + x * 4)] }
}

test('sprites: valid RGBA PNGs; a dark arrow with a white edge; ring stages grow and fade', () => {
  const tiny = pngPixels(encodePng(2, 1, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])))
  assert.deepEqual([tiny.w, tiny.h, tiny.rgba(1, 0)], [2, 1, [5, 6, 7, 8]])

  assert.equal(cursorHeight(960), 24)
  assert.equal(cursorHeight(200), 16)
  assert.equal(cursorHeight(4000), 48)
  const c = cursorSprite(24)
  const px = pngPixels(c.png)
  assert.deepEqual([px.w, px.h], [c.width, c.height])
  assert.deepEqual(px.rgba(0, c.height - 1)[3], 0, 'corner transparent')
  const inner = px.rgba(c.tip.x + 3, c.tip.y + 10)
  assert.ok(inner[0] < 40 && inner[3] === 255, `inside is dark: ${inner}`)
  const edge = px.rgba(c.tip.x - 1, c.tip.y + 10)
  assert.ok(edge[0] > 200 && edge[3] > 100, `left edge is white: ${edge}`)

  const r = ringSprites(960)
  assert.equal(r.pngs.length, RING_STAGES)
  const alpha = (png: Buffer) => {
    const p = pngPixels(png)
    let sum = 0
    let far = 0
    for (let y = 0; y < p.h; y++) {
      for (let x = 0; x < p.w; x++) {
        const a = p.rgba(x, y)[3]
        sum += a
        if (a > 0) far = Math.max(far, Math.hypot(x - r.center, y - r.center))
      }
    }
    return { sum, far }
  }
  const first = alpha(r.pngs[0])
  const last = alpha(r.pngs[RING_STAGES - 1])
  assert.ok(last.far > first.far * 1.5, 'it grows')
  assert.ok(last.sum / (last.far * last.far) < first.sum / (first.far * first.far), 'it fades')
  for (const png of r.pngs) assert.deepEqual(pngSize(png), { width: r.size, height: r.size })
})
