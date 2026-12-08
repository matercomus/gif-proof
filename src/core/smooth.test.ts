import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  boxFilters,
  glideMs,
  HOLD_MS,
  LABEL_TAIL_MS,
  LAST_HOLD_MS,
  LEAD_MS,
  mergeWindows,
  scrollMs,
  smoothConcat,
  smoothFilter,
  smoothGifArgs,
  smoothPlan,
  START_KEEP_MS,
  TAIL_MS,
  typeDelayMs,
} from './smooth.ts'
import { pageScript } from './smooth-page.ts'

/** A stream with a frame every `every` ms over [from, to). */
const stream = (from: number, to: number, every = 25) => {
  const out = []
  for (let t = from, i = 1; t < to; t += every, i++) out.push({ t, file: `smooth/raw/${String(i).padStart(6, '0')}.jpg` })
  return out
}

test('mergeWindows sorts, joins overlaps and drops empty windows', () => {
  assert.deepEqual(mergeWindows([[50, 80], [0, 10], [5, 20], [30, 30]]), [[0, 20], [50, 80]])
})

test('motion near actions plays in real time and idle waits are cut', () => {
  const t0 = 1_000_000
  const frames = stream(t0, t0 + 30_000)
  // One action 10 s in, one 25 s in: the 20 s of waiting around them must not play.
  const actions = [
    { verb: 'click', start: t0 + 10_000, end: t0 + 11_000 },
    { verb: 'scroll', start: t0 + 25_000, end: t0 + 26_000 },
  ]
  const plan = smoothPlan({ frames, actions, holds: [], startedAt: t0, endedAt: t0 + 30_000 })
  const kept = START_KEEP_MS + 2 * (1_000 + LEAD_MS + TAIL_MS)
  assert.equal(plan.tickMs, 50)
  assert.ok(Math.abs(plan.totalMs - (kept + LAST_HOLD_MS)) <= 100, `total ${plan.totalMs}`)
  // A busy stream gives a new picture on (nearly) every tick: motion, not a slideshow.
  const moving = plan.entries.filter((e) => e.ticks === 1).length
  assert.ok(moving > (kept / 50) * 0.9, `${moving} single-tick entries`)
})

test('a static page merges ticks of one picture into one entry', () => {
  const t0 = 0
  const frames = [{ t: 0, file: 'smooth/raw/000001.jpg' }]
  const plan = smoothPlan({ frames, actions: [{ verb: 'wait', start: 100, end: 600 }], holds: [], startedAt: t0, endedAt: 2_000 })
  assert.equal(plan.entries.length, 1)
  assert.equal(plan.entries[0].ticks * plan.tickMs, plan.totalMs)
})

test('a snap is held, then its caption fades after a short tail or at the next label', () => {
  const frames = stream(0, 10_000)
  const actions = [{ verb: 'click', start: 1_000, end: 2_000 }, { verb: 'click', start: 3_000, end: 4_000 }]
  const holds = [
    { t: 2_500, file: 'frame-001.hold.jpg', label: 'Clicked' },
    { t: 2_600, file: 'frame-002.hold.jpg', label: 'Toast shown' },
  ]
  const plan = smoothPlan({ frames, actions, holds, startedAt: 0, endedAt: 10_000 })
  const held = plan.entries.filter((e) => e.file.endsWith('.hold.jpg'))
  assert.deepEqual(held.map((e) => e.ticks * plan.tickMs), [HOLD_MS, HOLD_MS])
  const [a, b] = plan.labels
  assert.equal(a.text, 'Clicked')
  assert.equal(a.to, b.from, 'the next label replaces the first')
  assert.equal(b.to - b.from, HOLD_MS + LABEL_TAIL_MS)
})

test('the concat list repeats the last picture so its duration counts', () => {
  const text = smoothConcat({ entries: [{ file: 'a.jpg', ticks: 2 }, { file: 'b.jpg', ticks: 30 }], labels: [], totalMs: 1600, tickMs: 50 })
  assert.equal(text, "ffconcat version 1.0\nfile 'a.jpg'\nduration 0.100\nfile 'b.jpg'\nduration 1.500\nfile 'b.jpg'\n")
})

test('the filter resamples, scales, captions in windows and uses one palette', () => {
  const script = smoothFilter({
    fps: 20,
    width: 960,
    height: 600,
    captions: [{ file: 'smooth-label-1.txt', from: 1000, to: 4100 }],
    layout: { fontSize: 20, bar: 40, pad: 16 },
    barColor: '0x16181d',
    textColor: '0xf2f4f8',
    boxes: ['drawbox=x=1:y=1:w=2:h=2:color=0x3a3e46@1:t=fill'],
  })
  assert.match(script, /^\[0:v\]fps=20,scale=960:600:flags=lanczos,setsar=1,drawbox=/)
  assert.match(script, /pad=iw:ih\+40:0:0:color=0x16181d/)
  assert.match(script, /drawtext=textfile=smooth-label-1\.txt:expansion=none:.*enable='between\(t,1\.000,4\.099\)'/)
  assert.match(script, /palettegen=stats_mode=full/)
  assert.match(script, /paletteuse=dither=sierra2_4a:diff_mode=rectangle\[v\]/)
  assert.doesNotMatch(smoothFilter({ fps: 20, width: 960, height: 600, captions: null, layout: { fontSize: 20, bar: 40, pad: 16 }, barColor: '0', textColor: '0' }), /pad=|drawtext/)
})

test('box redactions from start are painted opaque on the stream; other marks are left to the page', () => {
  const f = boxFilters([
    { kind: 'redact', box: { x: 10.4, y: 20.6, width: 100, height: 30 } },
    { kind: 'outline', box: { x: 1, y: 1, width: 5, height: 5 } },
    { kind: 'redact', selector: '#account' },
  ])
  assert.deepEqual(f, ['drawbox=x=9:y=20:w=102:h=32:color=0x3a3e46@1:t=fill'])
})

test('the GIF command reads the filter from a file and loops forever', () => {
  const args = smoothGifArgs({ list: 'smooth.ffconcat', script: 'smooth.filter', output: 'out.gif' })
  assert.deepEqual(args.slice(args.indexOf('-f')), ['-f', 'concat', '-safe', '0', '-i', 'smooth.ffconcat', '-/filter_complex', 'smooth.filter', '-map', '[v]', '-loop', '0', '-f', 'gif', 'out.gif'])
})

test('cursor, scroll and typing paces stay in readable bounds', () => {
  assert.equal(glideMs(0), 350)
  assert.equal(glideMs(5_000), 950)
  assert.ok(glideMs(400) > glideMs(100))
  assert.equal(scrollMs(0), 450)
  assert.equal(scrollMs(-10_000), 1500)
  assert.equal(typeDelayMs(5), 70)
  assert.equal(typeDelayMs(1_000), 18)
})

test('the page script carries start annotations and hides redactions at the source', () => {
  const src = pageScript([{ kind: 'redact', selector: '#account' }])
  assert.match(src, /opacity:0 !important/)
  assert.match(src, /"selector":"#account"/)
  // It must be plain JavaScript once types are stripped: evaluating it defines nothing outside.
  assert.doesNotThrow(() => new Function(src))
})
