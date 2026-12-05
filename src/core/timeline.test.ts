import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  axisExpr,
  concatList,
  cursorPlan,
  entries,
  eventGifTime,
  frameDurations,
  frameStarts,
  motionIntervals,
  overlayScript,
  stickyLabels,
  toGifTime,
} from './timeline.ts'
import type { PointerEvent } from './types.ts'

const auto = (at: number) => ({ at, auto: true })

test('frame durations: real gaps, clamped to [100 ms, maxHold], last frame 2 s, snaps at least 1 s', () => {
  assert.deepEqual(frameDurations([auto(0), auto(250), auto(290), auto(5290), auto(6000)]), [250, 100, 1500, 710, 2000])
  assert.deepEqual(frameDurations([auto(0), auto(5000), auto(5600)], 3000), [3000, 600, 2000], 'maxHold is the cap')
  assert.deepEqual(frameDurations([auto(0), auto(5000)], 50), [100, 2000], 'a cap below 100 ms is 100 ms')
  assert.deepEqual(frameDurations([{ at: 0, auto: false }, auto(300), { at: 600, auto: false }, auto(3600)]), [1000, 300, 1500, 2000])
  assert.deepEqual(frameDurations([auto(0), auto(254)]), [250, 2000], 'rounded to the GIF centisecond')
  assert.deepEqual(frameDurations([auto(7)]), [2000])
  assert.deepEqual(frameStarts([250, 100, 1500]), { starts: [0, 250, 350], total: 1850 })
})

test('toGifTime: idle time cut out of the timeline moves pointer times with it', () => {
  // Frames at 0, 10 s (shown 1.5 s: 8.5 s of idle cut), 10.5 s (last).
  const ats = [0, 10_000, 10_500]
  const durations = frameDurations(ats.map(auto))
  const { starts } = frameStarts(durations)
  assert.deepEqual(durations, [1500, 500, 2000])
  assert.equal(toGifTime(-50, ats, durations, starts), 0, 'before the first frame')
  assert.equal(toGifTime(0, ats, durations, starts), 0)
  assert.equal(toGifTime(9_800, ats, durations, starts), 1470, 'just before a change stays just before it')
  assert.equal(toGifTime(5_000, ats, durations, starts), 750, 'proportional inside a cut stretch')
  assert.equal(toGifTime(10_000, ats, durations, starts), 1500)
  assert.equal(toGifTime(10_250, ats, durations, starts), 1750, 'uncut stretch: real time')
  assert.equal(toGifTime(10_600, ats, durations, starts), 2100, 'after the last capture: real time')
  assert.equal(toGifTime(99_999, ats, durations, starts), 3999, 'capped inside the last hold')
})

test('eventGifTime: an event just before a capture finished lands just before that frame', () => {
  const ats = [0, 10_000, 10_500]
  const durations = [1500, 500, 2000]
  const { starts } = frameStarts(durations)
  assert.equal(eventGifTime(10_200, ats, durations, starts), 1490, 'the frame started 200 ms before: it shows the result')
  assert.equal(eventGifTime(10_800, ats, durations, starts), 1990)
  assert.equal(eventGifTime(11_000, [0, 10_000, 12_000], [1500, 1500, 2000], [0, 1500, 3000]), 1500 + 750, 'past the lag: plain mapping')
  assert.equal(eventGifTime(300, ats, durations, starts), toGifTime(300, ats, durations, starts), 'the first frame has nothing before it')
  assert.equal(eventGifTime(9_000, ats, durations, starts), 1350)
})

test('acquisition clocks leave later clicks forward in time; a mixed legacy frame alone gets the lag correction', () => {
  const ats = [0, 1000, 2000]
  const durations = [1000, 1000, 2000]
  const { starts, total } = frameStarts(durations)
  assert.equal(eventGifTime(1200, ats, durations, starts, [true, true, true]), 1200)
  assert.equal(eventGifTime(1200, ats, durations, starts, [true, false, true]), 990)
  assert.equal(eventGifTime(2200, ats, durations, starts, [true, false, true]), 2200)
  const plan = cursorPlan(
    [ev('click', 200, 100, 1200), ev('click', 600, 400, 2200)],
    t => eventGifTime(t, ats, durations, starts, [true, false, true]),
    { width: 500, height: 400, total },
  )
  assert.deepEqual(plan.rings.map(r => r.at), [990, 2200])
  assert.deepEqual(plan.glides.map(g => [g.from, g.to]), [[590, 990], [1800, 2200]])
})

const ev = (kind: PointerEvent['kind'], x: number, y: number, at: number): PointerEvent => ({ kind, x, y, at, viewport: { width: 1000, height: 800 } })

test('cursor plan: rests at the centre, glides 400 ms to each target, a ring per click', () => {
  const map = (at: number) => at / 2 // stands in for toGifTime
  const plan = cursorPlan(
    [ev('click', 200, 100, 4000), ev('move', 1, 1, 100), ev('input', 500, 300, 1000), ev('click', 500, 300, 1100), ev('scroll', 0, 0, 1200)],
    map,
    { width: 500, height: 400, total: 3000 }
  )
  assert.deepEqual(plan.start, { x: 250, y: 200 })
  assert.deepEqual(plan.glides, [
    // input at 1000 ms real → 500 ms GIF, at (250, 150) in a picture half the viewport's width.
    { from: 100, to: 500, fx: 250, fy: 200, x: 250, y: 150 },
    // the click on the same spot needs no glide; the last click → GIF 2000.
    { from: 1600, to: 2000, fx: 250, fy: 150, x: 100, y: 50 },
  ])
  assert.deepEqual(plan.rings, [{ at: 550, x: 250, y: 150 }, { at: 2000, x: 100, y: 50 }])
  assert.deepEqual(motionIntervals(plan), [[100, 550], [1600, 2050], [550, 900], [2000, 2350]])

  // Targets closer than 400 ms: the glide starts at the previous arrival, never before 0.
  const quick = cursorPlan([ev('click', 0, 0, 100), ev('click', 999, 799, 300)], (at) => at, { width: 1000, height: 800, total: 5000 })
  assert.deepEqual(quick.glides.map((g) => [g.from, g.to]), [[0, 100], [100, 300]])
  // Clamped into the picture and inside the GIF.
  const late = cursorPlan([ev('click', 5000, -5, 9000)], (at) => at, { width: 1000, height: 800, total: 3000 })
  assert.deepEqual(late.glides[0], { from: 2590, to: 2990, fx: 500, fy: 400, x: 999, y: 0 })
})

test('entries: one per still frame, 50 ms steps only while something moves', () => {
  assert.deepEqual(entries([1500, 500, 2000], []), [
    { frame: 0, at: 0, duration: 1500 },
    { frame: 1, at: 1500, duration: 500 },
    { frame: 2, at: 2000, duration: 2000 },
  ])
  // A glide inside frame 0 over [1000, 1250): steps at 1000, 1050 … 1200, then still to 1500.
  assert.deepEqual(entries([1500, 2000], [[1000, 1250]]), [
    { frame: 0, at: 0, duration: 1000 },
    { frame: 0, at: 1000, duration: 50 },
    { frame: 0, at: 1050, duration: 50 },
    { frame: 0, at: 1100, duration: 50 },
    { frame: 0, at: 1150, duration: 50 },
    { frame: 0, at: 1200, duration: 50 },
    { frame: 0, at: 1250, duration: 250 },
    { frame: 1, at: 1500, duration: 2000 },
  ])
  // A step that would crowd a frame change (under 30 ms) is dropped; the change wins.
  const near = entries([1020, 1000], [[920, 1100]])
  assert.deepEqual(near.map((e) => [e.frame, e.at, e.duration]), [
    [0, 0, 920], [0, 920, 50], [0, 970, 50], [1, 1020, 50], [1, 1070, 30], [1, 1100, 920],
  ])
  const all = entries([1500, 500, 2000], [[100, 600], [1400, 2600]])
  assert.equal(all.reduce((a, e) => a + e.duration, 0), 4000, 'entries always add up to the GIF')
  assert.ok(all.every((e) => e.duration >= 20))
})

test('concat list: exact centiseconds at 100 fps per entry', () => {
  const text = concatList([{ frame: 0, at: 0, duration: 1500 }, { frame: 1, at: 1500, duration: 50 }], (i) => `cap-00${i + 1}.png`)
  assert.equal(text, [
    'ffconcat version 1.0',
    "file 'cap-001.png'", 'option framerate 100', 'duration 1.50',
    "file 'cap-002.png'", 'option framerate 100', 'duration 0.05',
    '',
  ].join('\n'))
})

test('overlay script for a known set of events: flat sums of between terms', () => {
  assert.equal(axisExpr(10, [], 'x'), '10')
  assert.equal(
    axisExpr(240, [{ from: 100, to: 500, fx: 250, fy: 200, x: 100, y: 200 }], 'x'),
    '240+-150*(gte(t,0.4995)+gte(t,0.0995)*lt(t,0.4995)*((t-0.1000)/0.4000)*((t-0.1000)/0.4000)*(3-2*((t-0.1000)/0.4000)))'
  )
  assert.equal(axisExpr(190, [{ from: 100, to: 500, fx: 250, fy: 200, x: 100, y: 200 }], 'y'), '190', 'no movement on y: no term')
  assert.equal(axisExpr(0, [{ from: 300, to: 300, fx: 0, fy: 0, x: 7, y: 0 }], 'x'), '0+7*gte(t,0.2995)', 'zero-length glide is a jump')

  const plan = cursorPlan([ev('click', 200, 100, 1000)], (at) => at, { width: 1000, height: 800, total: 3000 })
  const script = overlayScript(plan, { cursorTip: { x: 4, y: 4 }, ringCenter: 20 })
  const lines = script.trimEnd().split(';\n')
  assert.equal(lines.length, 8, 'seven ring stages, then the cursor')
  assert.equal(lines[0], "[0:v][2:v]overlay=x='gte(t,0.9995)*lt(t,1.0495)*180':y='gte(t,0.9995)*lt(t,1.0495)*80':format=rgb:enable='gte(t,0.9995)*lt(t,1.0495)'[r0]")
  assert.equal(lines[6], "[r5][8:v]overlay=x='gte(t,1.2995)*lt(t,1.3495)*180':y='gte(t,1.2995)*lt(t,1.3495)*80':format=rgb:enable='gte(t,1.2995)*lt(t,1.3495)'[r6]")
  const g = '(gte(t,0.9995)+gte(t,0.5995)*lt(t,0.9995)*((t-0.6000)/0.4000)*((t-0.6000)/0.4000)*(3-2*((t-0.6000)/0.4000)))'
  assert.equal(lines[7], `[r6][1:v]overlay=x='496+-300*${g}':y='396+-300*${g}':format=rgb[v]`)
  assert.ok(script.endsWith('[v]\n'))

  const noClicks = overlayScript(cursorPlan([ev('input', 500, 400, 10)], (at) => at, { width: 1000, height: 800, total: 3000 }), { cursorTip: { x: 4, y: 4 }, ringCenter: 20 })
  assert.equal(noClicks, "[0:v][1:v]overlay=x='496':y='396':format=rgb[v]\n", 'no rings without clicks')
})

test('sticky labels: a label stays until the next one', () => {
  assert.deepEqual(stickyLabels([{ label: null }, { label: 'Sign in' }, { label: null }, { label: 'Home' }, { label: null }]), [null, 'Sign in', 'Sign in', 'Home', 'Home'])
})
