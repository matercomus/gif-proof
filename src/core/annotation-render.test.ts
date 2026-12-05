import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { renderAnnotations } from './annotation-render.ts'
import type { Annotation } from './annotations.ts'
import type { CaptureEnv } from './capture.ts'
import { pngSize } from './ffmpeg.ts'
import { realRun } from './proof-store.ts'
import { encodePng } from './sprites.ts'
import { tempRoot } from './test-helpers.ts'

const ffmpeg = process.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg'
const filters = await realRun(ffmpeg, ['-hide_banner', '-filters'])
const noFfmpeg = filters.code !== 0 && 'ffmpeg unavailable'
const noDrawtext = noFfmpeg || (!/^\s*\S+\s+drawtext\s/m.test(filters.stdout) && 'drawtext unavailable')
const w = 320
const h = 160
type Rgba = [number, number, number, number]
const base: Rgba = [170, 180, 190, 255]

function image(paint: (x: number, y: number) => Rgba = () => base) {
  const pixels = Buffer.alloc(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) pixels.set(paint(x, y), (y * w + x) * 4)
  }
  return encodePng(w, h, pixels)
}

async function fixture() {
  const { root, cleanup } = await tempRoot()
  const env: CaptureEnv = { root, ffmpegBin: ffmpeg, run: realRun, orcaBin: '', pluginKey: '' }
  async function render(annotations: Annotation[], png = image()) {
    const file = path.join(root, 'frame.png')
    await writeFile(file, png)
    await renderAnnotations(env, file, annotations)
    assert.deepEqual(pngSize(await readFile(file)), { width: w, height: h })
    // Independently decode the output to inspect actual RGBA values, not filter arguments.
    const raw = path.join(root, 'decoded.rgba')
    const result = await realRun(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', raw])
    assert.equal(result.code, 0, result.stderr)
    const pixels = await readFile(raw)
    assert.equal(pixels.length, w * h * 4)
    return { pixels, at: (x: number, y: number) => Array.from(pixels.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)) }
  }
  return { env, root, cleanup, render }
}

test('default marker and custom marker are translucent and confined to their boxes; outline leaves interior intact', { skip: noFfmpeg }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const result = await f.render([
    { kind: 'highlight', box: { x: 10.4, y: 11.2, width: 19.1, height: 18.3 } },
    { kind: 'highlight', style: 'marker', color: '#ff0088', box: { x: 50, y: 10, width: 20, height: 20 } },
    { kind: 'outline', box: { x: 90, y: 10, width: 20, height: 20 } },
    { kind: 'highlight', progress: 0.5, box: { x: 120, y: 10, width: 20, height: 20 } },
  ])
  assert.deepEqual(result.at(9, 11), base)
  assert.deepEqual(result.at(10, 11), [190, 193, 159, 255])
  assert.deepEqual(result.at(29, 29), result.at(10, 11))
  assert.deepEqual(result.at(30, 29), base)
  assert.deepEqual(result.at(60, 20), [190, 137, 177, 255])
  assert.deepEqual(result.at(90, 20), [37, 99, 235, 255])
  assert.deepEqual(result.at(100, 20), base)
  assert.deepEqual(result.at(110, 20), base)
  assert.deepEqual(result.at(129, 20), [190, 193, 159, 255])
  assert.deepEqual(result.at(130, 20), base)
})

test('spotlight dims only the surrounding pixels, preserving clipped targets and multiple targets', { skip: noFfmpeg }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const result = await f.render([
    { kind: 'highlight', style: 'spotlight', box: { x: -4, y: -3, width: 20, height: 20 } },
    { kind: 'highlight', style: 'spotlight', box: { x: 150, y: 30, width: 20, height: 20 } },
  ])
  assert.deepEqual(result.at(0, 0), base)
  assert.deepEqual(result.at(15, 16), base)
  assert.deepEqual(result.at(160, 40), base)
  assert.deepEqual(result.at(16, 16), [68, 72, 76, 255])
  assert.deepEqual(result.at(200, 40), [68, 72, 76, 255])
})

test('redaction overwrites every intersecting pixel, including tiny and clipped regions, independent of source RGBA', { skip: noFfmpeg }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const boxes: Annotation[] = [
    { kind: 'redact', box: { x: 5.2, y: 5.2, width: 0.1, height: 0.1 } },
    { kind: 'redact', box: { x: -1, y: 20, width: 12, height: 10 } },
    { kind: 'redact', box: { x: w - 0.5, y: h - 0.5, width: 2, height: 2 } },
    // A later marker must not make a tiny redaction source-dependent.
    { kind: 'highlight', box: { x: 5, y: 5, width: 1, height: 1 } },
  ]
  const a = await f.render(boxes, image(() => [255, 19, 87, 0]))
  const b = await f.render(boxes, image(() => [1, 237, 29, 255]))
  for (const [x, y] of [[5, 5], [w - 1, h - 1]]) {
    assert.deepEqual(a.at(x, y), b.at(x, y))
    assert.equal(a.at(x, y)[3], 255)
  }
  for (let y = 20; y < 30; y++) {
    for (let x = 0; x < 11; x++) {
      assert.deepEqual(a.at(x, y), b.at(x, y))
      assert.equal(a.at(x, y)[3], 255)
    }
  }
  assert.notDeepEqual(a.at(0, 20), a.at(4, 20))
  assert.deepEqual(a.at(6, 5), [255, 19, 87, 0])
  assert.deepEqual(b.at(11, 20), [1, 237, 29, 255])
})

test('badge and literal Unicode labels occupy their intended corners without changing distant pixels', { skip: noDrawtext }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const result = await f.render([
    { kind: 'badge', step: 7, box: { x: 20, y: 20, width: 100, height: 80 } },
    { kind: 'text', text: "中文 %{invalid} ' , : ; [x] \\", position: 'bottom-right' },
  ])
  assert.deepEqual(result.at(24, 24), [37, 99, 235, 255])
  assert.deepEqual(result.at(w - 5, h - 5), [22, 24, 29, 255])
  assert.deepEqual(result.at(w - 1, h - 1), base)
  assert.deepEqual(result.at(1, 1), base)
  assert.deepEqual(result.at(150, 80), base)
  let badgeGlyph = false
  let labelGlyph = false
  for (let y = 24; y < 45; y++) {
    for (let x = 24; x < 45; x++) {
      if (result.at(x, y).slice(0, 3).every(c => c > 200)) badgeGlyph = true
    }
  }
  for (let y = h - 30; y < h - 4; y++) {
    for (let x = 100; x < w - 4; x++) {
      if (result.at(x, y).slice(0, 3).every(c => c > 200)) labelGlyph = true
    }
  }
  assert.ok(badgeGlyph, 'badge has a drawn numeral')
  assert.ok(labelGlyph, 'literal label has drawn glyphs')
})

test('failure after decoding leaves the original PNG untouched and removes scratch files', { skip: noFfmpeg }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const original = image()
  const file = path.join(f.root, 'frame.png')
  await writeFile(file, original)
  f.env.run = (cmd, args, opts) => args.includes('-vf')
    ? Promise.resolve({ code: 8, stdout: '', stderr: "No such filter: 'drawtext'" })
    : realRun(cmd, args, opts)
  await assert.rejects(renderAnnotations(f.env, file, [{ kind: 'text', text: 'literal' }]), /require ffmpeg with the drawtext filter/)
  assert.deepEqual(await readFile(file), original)
  assert.deepEqual(await readdir(f.root), ['frame.png'])
})

test('unresolved and out-of-frame redaction fail closed; missing ffmpeg does not replace the input', async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const original = image()
  const file = path.join(f.root, 'frame.png')
  await writeFile(file, original)
  f.env.run = async () => ({ code: 127, stdout: '', stderr: '' })
  await assert.rejects(renderAnnotations(f.env, file, [{ kind: 'redact', selector: '.secret' }]), /not been resolved/)
  await assert.rejects(renderAnnotations(f.env, file, [{ kind: 'redact', box: { x: w, y: 0, width: 1, height: 1 } }]), /does not intersect/)
  await assert.rejects(renderAnnotations(f.env, file, [{ kind: 'redact', box: { x: 0, y: 0, width: 1, height: 1 } }]), /requires ffmpeg/)
  assert.deepEqual(await readFile(file), original)
  assert.deepEqual(await readdir(f.root), ['frame.png'])
})

test('all text corner positions honor the image edge and clamp a boxed label at a clipped corner', { skip: noDrawtext }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const result = await f.render([
    { kind: 'text', text: 'A', position: 'top-left' },
    { kind: 'text', text: 'B', position: 'top-right' },
    { kind: 'text', text: 'C', position: 'bottom-left' },
    { kind: 'text', text: 'D', position: 'bottom-right' },
    { kind: 'text', text: 'E', box: { x: -3, y: 60, width: 4, height: 5 }, position: 'top-right' },
  ])
  for (const [x, y] of [[4, 4], [w - 5, 4], [4, h - 5], [w - 5, h - 5], [1, 65]]) {
    assert.deepEqual(result.at(x, y), [22, 24, 29, 255])
  }
  assert.deepEqual(result.at(w / 2, h / 2), base)
})

test('overlapping text cannot reintroduce source pixels into a redacted region', { skip: noDrawtext }, async (t) => {
  const f = await fixture()
  t.after(f.cleanup)
  const annotations: Annotation[] = [
    { kind: 'redact', box: { x: 0, y: 0, width: 80, height: 40 } },
    { kind: 'text', text: 'Redacted', position: 'top-left' },
  ]
  const a = await f.render(annotations, image(() => [255, 19, 87, 0]))
  const b = await f.render(annotations, image(() => [1, 237, 29, 255]))
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 80; x++) {
      assert.deepEqual(a.at(x, y), b.at(x, y))
      assert.equal(a.at(x, y)[3], 255)
    }
  }
})

test('different CJK characters draw different glyphs when a CJK font is installed', { skip: noDrawtext }, async (t) => {
  const fonts = await realRun('fc-list', [':charset=4e2d 7530'])
  if (fonts.code !== 0 || !fonts.stdout.trim()) {
    t.skip('no discoverable CJK font')
    return
  }
  const f = await fixture()
  t.after(f.cleanup)
  const a = await f.render([{ kind: 'text', text: '中' }])
  const b = await f.render([{ kind: 'text', text: '田' }])
  // A missing-glyph font would render both labels as identical tofu boxes.
  assert.notDeepEqual(a.pixels, b.pixels)
})
