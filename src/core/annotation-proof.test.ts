import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { parseAnnotations } from './annotations.ts'
import { createProofStore, realRun } from './proof-store.ts'
import { encodePng } from './sprites.ts'
import { fakeRun, tempRoot } from './test-helpers.ts'

test('annotation spec rejects ambiguous targets and misspelled options', () => {
  const box = { x: 4, y: 8, width: 10, height: 12 }
  for (const invalid of [
    { kind: 'redact' }, { kind: 'redact', box, selector: 'input' },
    { kind: 'redact', box: { ...box, width: 0 } }, { kind: 'redact', box, fromMs: 200 },
    { kind: 'badge', selector: 'button', step: -1 }, { kind: 'text', text: '' },
    { kind: 'highlight', box, color: 'gold' }, [], null,
  ]) assert.throws(() => parseAnnotations(invalid))
  assert.deepEqual(parseAnnotations({ kind: 'redact', box }), [{ kind: 'redact', box }])
})

test('every decoded GIF frame protects the same region through automatic snaps, explicit snaps and cursor motion', async t => {
  if ((await realRun('ffmpeg', ['-version'])).code === 127) return t.skip('requires ffmpeg')
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  let at = 10000
  let tick = 0
  const width = 128
  const height = 96
  const box = { x: 4, y: 5, width: 28, height: 21 }
  const fixture = fakeRun({
    browserImage: () => {
      const pixels = Buffer.alloc(width * height * 4, 255)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4
          const privatePixel = y >= box.y && y < box.y + box.height && x >= box.x && x < box.x + box.width
          if (privatePixel) pixels[i + 1] = 0 // saturated magenta canary
          else pixels[i] = pixels[i + 1] = pixels[i + 2] = 30 + tick * 50
        }
      }
      tick++
      return encodePng(width, height, pixels)
    },
    override: call => call.args[0] === 'eval' ? {
      code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { w: width, h: height, now: at,
        ev: [{ k: 'click', x: 100, y: 65, t: at }] } }),
    } : undefined,
  })
  let recorderAlive = true
  const store = createProofStore({
    root, now: () => at, orcaBin: 'orca', ffmpegBin: 'ffmpeg',
    run: (cmd, args, opts) => cmd === 'ffmpeg' ? realRun(cmd, args, opts) : fixture.run(cmd, args, opts),
    spawnRecorder: () => 10, isAlive: () => recorderAlive, isRecorderProcess: async () => true, stopProcess: async () => { recorderAlive = false },
  })
  const session = await store.start({ auto: true, annotations: [{ kind: 'redact', box }] })
  assert.ok((await store.autoSnap()).frame)
  at += 650
  await store.snap()
  assert.equal(await store.pollPointer(session.id), 1)
  at += 650
  assert.ok((await store.autoSnap()).frame)
  const gif = await store.finish()
  const raw = path.join(root, 'decoded.rgb')
  const decode = await realRun('ffmpeg', ['-v', 'error', '-ignore_loop', '1', '-i', gif.path, '-fps_mode', 'passthrough',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', raw])
  assert.equal(decode.code, 0, decode.stderr)
  const pixels = await readFile(raw)
  const stride = gif.width * gif.height * 3
  assert.equal(pixels.length % stride, 0)
  assert.ok(pixels.length / stride > tick, 'cursor animation added intermediate frames')
  for (let frame = 0; frame < pixels.length / stride; frame++) {
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) {
        const i = frame * stride + (y * gif.width + x) * 3
        assert.ok(pixels[i] - pixels[i + 1] < 60 && pixels[i + 2] - pixels[i + 1] < 60,
          `private pixel visible in frame ${frame + 1} at (${x},${y})`)
      }
    }
  }
})
