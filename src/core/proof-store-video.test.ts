// start --video and finish with a screen recording, with every screencast function faked:
// no GNOME, no real recording. The fakes write tiny files where the real ones would.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProofStore, defaultIsScreencastHelper, ProofError } from './proof-store.ts'
import { ScreencastError, type LocateResult, type StartOptions as ScStart } from './screencast.ts'
import type { ProofStoreOptions, ScreencastFns } from './types.ts'
import { fakeRun, shot, tempRoot, type FakeOptions } from './test-helpers.ts'
import { locateMoments, MIN_STRETCH_MS } from './video.ts'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()
const VIDEO_PID = 777
const RECORDER_PID = 4242

type Log = { signalled: number[]; start: ScStart[]; stills: string[]; stillTimes: number[]; stop: number; locate: Parameters<ScreencastFns['locate']>[1][]; render: Parameters<ScreencastFns['render']>[1][] }

async function setup(o: { sc?: Partial<ScreencastFns>; fake?: FakeOptions; startErr?: Error; locate?: LocateResult; stopErr?: Error; renderErr?: Error; isHelper?: (pid: number) => Promise<boolean> } = {}) {
  const { root, cleanup } = await tempRoot()
  let clock = T0
  let picture = 0
  const f = fakeRun({ browserImage: () => shot(picture), page: () => ({ url: 'http://x/', title: 'Page' }), ...o.fake })
  const alive = new Set<number>()
  const log: Log = { signalled: [], start: [], stills: [], stillTimes: [], stop: 0, locate: [], render: [] }
  const sc: Partial<ScreencastFns> = {
    detect: async () => ({ ok: true, backend: 'gnome-window', fallback: null, reason: 'Mutter can record the focused window.', gjs: 'gjs', helper: 'h.js' }),
    start: async (s) => {
      log.start.push(s)
      const still = await s.confirm?.still()
      if (still) {
        assert.ok(existsSync(still.file), 'the check still is on disk while it is checked')
        log.stills.push(still.file)
        log.stillTimes.push(still.at)
      }
      if (o.startErr) throw o.startErr
      await writeFile(`${s.file}.mkv`, 'raw video')
      await writeFile(`${s.file}.log`, '{"event":"started"}\n')
      alive.add(VIDEO_PID)
      return { backend: s.backend, pid: VIDEO_PID, file: `${s.file}.mkv`, startedAt: T0 + 500, log: `${s.file}.log`, located: { ok: true, x: 0, y: 0, width: 10, height: 10, score: 0.99, scale: 1.25, atMs: 900 } }
    },
    stop: async (h) => {
      log.stop++
      log.signalled.push(h.pid)
      alive.delete(h.pid)
      if (o.stopErr) throw o.stopErr
      return { file: h.file, ok: true, reason: 'signal', bytes: 9, cpuMs: null }
    },
    locate: async (_run, l) => {
      log.locate.push(l)
      return o.locate ?? { ok: true, x: 40, y: 60, width: 1280, height: 720, score: 0.97, scale: 1, atMs: l.atMs }
    },
    render: async (_run, r) => {
      log.render.push(r)
      if (o.renderErr) throw o.renderErr
      await writeFile(`${r.out}.mp4`, 'mp4 bytes')
      await writeFile(`${r.out}.gif`, 'GIF89a-video')
      const info = (ext: string, fps: number, frames: number) => ({ path: `${r.out}.${ext}`, bytes: 9, width: 960, height: 580, durationMs: 9000, frames, fps })
      return { mp4: info('mp4', 30, 270), gif: info('gif', 15, 135), warnings: [] }
    },
    ...o.sc,
  }
  const opts: ProofStoreOptions = {
    root,
    run: f.run,
    now: () => clock,
    ffmpegBin: 'ffmpeg',
    orcaBin: 'orca',
    gitBin: 'git',
    screencast: sc,
    spawnRecorder: () => {
      alive.add(RECORDER_PID)
      return RECORDER_PID
    },
    isAlive: (pid) => alive.has(pid),
    isScreencastHelper: (pid) => (o.isHelper ? o.isHelper(pid) : Promise.resolve(true)),
    isRecorderProcess: async () => true,
    stopProcess: async (pid) => {
      log.signalled.push(pid)
      alive.delete(pid)
    },
  }
  const store = createProofStore(opts)
  /** Three kept browser frames, 3 to 4 s apart, the middle one labelled, then 4 s more. */
  const record = async () => {
    clock = T0 + 1000
    await store.autoSnap({ source: 'browser' })
    clock = T0 + 4000
    picture = 100
    await store.snap({ source: 'browser', label: 'Opened the menu' })
    clock = T0 + 8000
    picture = 200
    await store.autoSnap({ source: 'browser' })
    clock = T0 + 12000
  }
  return { root, store, cleanup, log, alive, record, setClock: (t: number) => (clock = t), ...f }
}

test('start --video records beside the stills: options, check still, Session.video', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, video: true, maxSeconds: 90 })
    const sdir = path.join(t.store.dir, s.id)
    assert.equal(t.log.start.length, 1)
    const o = t.log.start[0]
    assert.equal(o.backend, 'gnome-window')
    assert.equal(o.file, path.join(sdir, 'screen'))
    assert.equal(o.fps, 30)
    assert.equal(o.maxSeconds, 90, 'stops with the still recorder')
    assert.equal(o.watchDir, sdir, 'stops when the session folder goes')
    assert.equal(path.dirname(t.log.stills[0]), sdir, 'the check still stays in the session folder')
    assert.ok(t.of('orca').some((c) => c.args[0] === 'screenshot'), 'auto checks with the browser tab first')
    assert.deepEqual(s.video, { backend: 'gnome-window', pid: VIDEO_PID, file: path.join(sdir, 'screen.mkv'), startedAt: T0 + 500, log: path.join(sdir, 'screen.log'), scale: 1.25 })
    assert.equal(s.videoUnavailable, undefined)
    assert.equal(s.recorder?.pid, RECORDER_PID, 'the still recorder runs too')
    assert.deepEqual((await readdir(sdir)).filter((n) => n.startsWith('confirm-')), [], 'the check still is deleted')
    assert.deepEqual((await t.store.active())?.video, s.video)
  } finally {
    await t.cleanup()
  }
})

test('start --video on a window session checks with the Orca window shot', async () => {
  const t = await setup()
  try {
    await t.store.start({ auto: true, video: true, source: 'window' })
    assert.ok(t.of('orca').some((c) => c.args[0] === 'plugin' && c.args[1] === 'shot' && c.args.includes('--window')))
    assert.ok(!t.of('orca').some((c) => c.args[0] === 'screenshot'))
  } finally {
    await t.cleanup()
  }
})

test('start --video falls back to stills, saying why in one sentence, and never fails', async () => {
  const cases: { name: string; o: Parameters<typeof setup>[0]; reason: RegExp }[] = [
    { name: 'not available', o: { sc: { detect: async () => ({ ok: false, reason: 'This is a X11 session, and video recording is built only for GNOME on Wayland.' }) } }, reason: /^This is a X11 session.*Wayland\.$/ },
    {
      name: 'not focused',
      o: { startErr: new ScreencastError('not_focused', 'Orca was not the focused window when recording started, so the recording was stopped and deleted (the still was not found on screen)') },
      reason: /^Orca was not the focused window .*on screen\)\.$/,
    },
    { name: 'start error', o: { startErr: new ScreencastError('start_failed', 'video recording did not start: no PipeWire') }, reason: /^Video recording did not start: no PipeWire\.$/ },
    {
      name: 'screen locked',
      o: { startErr: new ScreencastError('start_failed', 'video recording did not start: Mutter would not record the focused window: GDBus.Error:org.freedesktop.DBus.Error.Failed: Session creation inhibited') },
      reason: /^GNOME is not allowing screen recording right now, most likely because the screen is locked\.$/,
    },
    { name: 'detect throws', o: { sc: { detect: async () => { throw new Error('gjs crashed.') } } }, reason: /^Gjs crashed\.$/ },
  ]
  for (const c of cases) {
    const t = await setup(c.o)
    try {
      const s = await t.store.start({ auto: true, video: true })
      assert.equal(s.video, null, c.name)
      assert.match(s.videoUnavailable ?? '', c.reason, c.name)
      assert.equal(s.recorder?.pid, RECORDER_PID, `${c.name}: stills record`)
      assert.equal((await t.store.active())?.videoUnavailable, s.videoUnavailable)
      assert.deepEqual((await readdir(path.join(t.store.dir, s.id))).filter((n) => n !== 'session.json'), [], `${c.name}: nothing left behind`)
    } finally {
      await t.cleanup()
    }
  }
})

test('start --video needs the automatic recorder', async () => {
  const t = await setup()
  try {
    await assert.rejects(t.store.start({ video: true }), (e: unknown) => e instanceof ProofError && e.code === 'invalid')
  } finally {
    await t.cleanup()
  }
})

test('finish with a hit: MP4 and the GIF cut from it, Proof.video, sidecar, raw recording deleted', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, video: true })
    const sdir = path.join(t.store.dir, s.id)
    await t.record()
    const ffBefore = t.of('ffmpeg').length
    const p = await t.store.finish({ maxWidth: 800 })
    assert.equal(t.log.stop, 1)
    // Located with the longest still stretch, verified with the stretch farthest from it.
    const l = t.log.locate[0]
    assert.equal(l.still, path.join(sdir, 'frame-002.png'))
    assert.equal(l.atMs, 4000 + 700 + 150 - 500)
    assert.equal(l.verify?.still, path.join(sdir, 'frame-003.png'))
    assert.equal(l.verify?.atMs, 8000 + 700 + 150 - 500)
    assert.equal(l.scale, 1.25, 'the start check scale is the hint')
    const r = t.log.render[0]
    assert.deepEqual(r.crop, { x: 40, y: 60, width: 1280, height: 720 })
    assert.equal(r.fromMs, 500, 'from the first kept frame')
    assert.equal(r.toMs, 8000 + 700 + 1000 - 500, 'to the last change plus a short hold')
    assert.deepEqual(r.captions, [
      { atMs: 500, text: 'Page' },
      { atMs: 3500, text: 'Opened the menu' },
    ])
    assert.equal(r.clockStart, T0 + 500)
    assert.equal(r.maxWidth, 800)
    assert.equal(path.dirname(r.out), sdir, 'rendered inside the session folder')
    assert.equal(t.of('ffmpeg').slice(ffBefore).filter((c) => c.args.includes('concat') || c.args.includes('cap-%03d.png')).length, 0, 'no stills GIF')

    assert.equal(await readFile(p.path, 'utf8'), 'GIF89a-video', 'the GIF is the one cut from the video')
    const mp4 = path.join(t.store.dir, `${p.id}.mp4`)
    assert.deepEqual(p.video, { path: mp4, bytes: 9, fps: 30, durationMs: 9000, width: 960, height: 580 })
    assert.equal(p.fps, 15)
    assert.equal(p.frameCount, 135)
    assert.equal(p.width, 960)
    assert.equal(p.warnings, undefined)
    const side = JSON.parse(await readFile(path.join(t.store.dir, `${p.id}.json`), 'utf8'))
    assert.deepEqual(side.video, { file: `${p.id}.mp4`, copy: null, fps: 30, durationMs: 9000, width: 960, height: 580 })
    assert.ok(!existsSync(sdir), 'session folder and raw recording deleted')
    assert.deepEqual((await t.store.list())[0].video, p.video, 'list reads video back')
    assert.deepEqual((await readdir(t.store.dir)).filter((n) => n.startsWith('.')).sort(), ['.gitignore'], 'no partial or work files')
  } finally {
    await t.cleanup()
  }
})

test('finish with a miss: the GIF from the stills, a warning, no MP4, raw recording deleted', async () => {
  const t = await setup({ locate: { ok: false, reason: 'the still was not found on screen', score: 0.4 } })
  try {
    const s = await t.store.start({ auto: true, video: true })
    await t.record()
    const p = await t.store.finish()
    assert.equal(p.video, null)
    assert.equal(t.log.render.length, 0, 'never cut without a verified hit')
    assert.match(p.warnings?.join('\n') ?? '', /^Video was dropped, so the GIF is built from the stills: the page was not found in the recording \(the still was not found on screen\)\.$/m)
    assert.equal(p.frameCount, 3)
    assert.notEqual(await readFile(p.path, 'utf8'), 'GIF89a-video')
    assert.ok(!existsSync(path.join(t.store.dir, `${p.id}.mp4`)))
    assert.equal(JSON.parse(await readFile(path.join(t.store.dir, `${p.id}.json`), 'utf8')).video, null)
    assert.ok(!existsSync(path.join(t.store.dir, s.id)))
  } finally {
    await t.cleanup()
  }
})

test('finish falls back when the recording is missing, the cut fails, or no still stayed long enough', async () => {
  const cases: { name: string; o: Parameters<typeof setup>[0]; short?: boolean; reason: RegExp }[] = [
    { name: 'missing', o: { stopErr: new ScreencastError('no_file', 'the recording /x/screen.mkv is missing or empty') }, reason: /the recording is missing or unreadable \(the recording \/x\/screen\.mkv is missing or empty\)/ },
    { name: 'render', o: { renderErr: new ScreencastError('encode_failed', 'this ffmpeg has no H.264 encoder (libx264 or libopenh264)') }, reason: /the video could not be cut \(this ffmpeg has no H\.264 encoder/ },
    { name: 'short', o: {}, short: true, reason: /no still stayed on screen long enough/ },
  ]
  for (const c of cases) {
    const t = await setup(c.o)
    try {
      const s = await t.store.start({ auto: true, video: true })
      if (c.short) {
        t.setClock(T0 + 1000)
        await t.store.autoSnap({ source: 'browser' })
        t.setClock(T0 + 1500)
      } else await t.record()
      const p = await t.store.finish()
      assert.equal(p.video, null, c.name)
      assert.match(p.warnings?.join('\n') ?? '', c.reason, c.name)
      assert.ok(!existsSync(path.join(t.store.dir, s.id)), c.name)
      assert.deepEqual((await readdir(t.store.dir)).filter((n) => n.endsWith('.mp4')), [], c.name)
    } finally {
      await t.cleanup()
    }
  }
})

test('the raw recording is deleted on keep-frames, cancel, start --force and a failed finish', async () => {
  const raw = (sdir: string) => ['screen.mkv', 'screen.log'].filter((n) => existsSync(path.join(sdir, n)))
  // keepFrames keeps the stills only.
  {
    const t = await setup()
    try {
      const s = await t.store.start({ auto: true, video: true })
      const sdir = path.join(t.store.dir, s.id)
      await t.record()
      assert.deepEqual(raw(sdir), ['screen.mkv', 'screen.log'])
      await t.store.finish({ keepFrames: true })
      assert.deepEqual(raw(sdir), [])
      assert.deepEqual((await readdir(sdir)).sort(), ['frame-001.png', 'frame-002.png', 'frame-003.png', 'session.json'])
    } finally {
      await t.cleanup()
    }
  }
  // cancel and start --force stop the helper and delete the folder with it.
  {
    const t = await setup()
    try {
      const a = await t.store.start({ auto: true, video: true })
      assert.ok(t.alive.has(VIDEO_PID))
      await t.store.start({ auto: true, force: true })
      assert.ok(!t.alive.has(VIDEO_PID), 'force stops the old recording')
      assert.ok(!existsSync(path.join(t.store.dir, a.id)))
      const b = await t.store.start({ auto: true, video: true, force: true })
      await t.store.cancel()
      assert.ok(!t.alive.has(VIDEO_PID), 'cancel stops the recording')
      assert.ok(!existsSync(path.join(t.store.dir, b.id)))
    } finally {
      await t.cleanup()
    }
  }
})

test('finish --fps with a video session is refused before anything stops', async () => {
  const t = await setup()
  try {
    await t.store.start({ auto: true, video: true })
    await t.record()
    await assert.rejects(t.store.finish({ fps: 4 }), (e: unknown) => e instanceof ProofError && e.code === 'invalid' && /Finish without --fps/.test(e.hint ?? ''))
    assert.ok(t.alive.has(VIDEO_PID) && t.alive.has(RECORDER_PID), 'both still record')
    assert.equal(t.log.stop, 0)
  } finally {
    await t.cleanup()
  }
})

test('--out copies the MP4 beside the GIF copy; remove deletes both and the copies', async () => {
  const t = await setup()
  try {
    await t.store.start({ auto: true, video: true })
    await t.record()
    const p = await t.store.finish({ out: 'docs/proofs/menu.gif' })
    const gifCopy = path.join(t.root, 'docs', 'proofs', 'menu.gif')
    const mp4Copy = path.join(t.root, 'docs', 'proofs', 'menu.mp4')
    assert.equal(p.embedPath, 'docs/proofs/menu.gif')
    assert.equal(await readFile(mp4Copy, 'utf8'), 'mp4 bytes')
    assert.equal(await readFile(gifCopy, 'utf8'), 'GIF89a-video')
    assert.equal(JSON.parse(await readFile(path.join(t.store.dir, 'menu.json'), 'utf8')).video.copy, 'docs/proofs/menu.mp4')

    // A stills-only proof of the same name replaces the video one, its MP4 and copy included.
    await mkdir(path.join(t.root, 'docs'), { recursive: true })
    await t.store.start({ auto: true, force: true })
    await t.record()
    const again = await t.store.finish({ out: 'docs/proofs/menu.gif' })
    assert.equal(again.video, null)
    assert.ok(!existsSync(mp4Copy) && !existsSync(path.join(t.store.dir, 'menu.mp4')))

    await t.store.start({ auto: true, video: true, force: true })
    await t.record()
    await t.store.finish({ out: 'docs/proofs/menu.gif' })
    await t.store.remove('menu')
    for (const f of [gifCopy, mp4Copy, path.join(t.store.dir, 'menu.gif'), path.join(t.store.dir, 'menu.mp4'), path.join(t.store.dir, 'menu.json')]) {
      assert.ok(!existsSync(f), `${f} removed`)
    }
  } finally {
    await t.cleanup()
  }
})

test('locateMoments: needs a long still stretch, verifies far away, keeps one size, skips file frames', () => {
  const fr = (at: number, source: 'browser' | 'file' = 'browser') => ({ file: `f${at}.png`, label: null, at, source, auto: true })
  const big = () => ({ width: 100, height: 50 })
  // One long stretch: the second look is near its end.
  const one = locateMoments([fr(0)], big, 0, 6000)
  assert.ok(one)
  assert.equal(one.first.index, 0)
  assert.equal(one.verify.index, 0)
  assert.ok(one.verify.atMs - one.first.atMs >= 1500)
  // Too short everywhere.
  assert.equal(locateMoments([fr(0), fr(1000), fr(2000)], big, 0, 2000 + MIN_STRETCH_MS - 1), null)
  // A different size is never the verify still; a file frame is never used.
  const sizes = [big(), { width: 10, height: 10 }, big()]
  const m = locateMoments([fr(0), fr(3000), fr(6000, 'file')], (i) => sizes[i], 0, 9000)
  assert.ok(m)
  assert.equal(m.first.index, 0)
  assert.equal(m.verify.index, 0, 'falls back to the end of the first stretch')
})

test('650 ms screenshot latency preserves video confirmation, anchors, cut and subtitle timing', async t => {
  let request = T0
  const fixture = await setup({ fake: { browserImage: () => {
    fixture.setClock(request + 650)
    return shot(0)
  } } })
  t.after(fixture.cleanup)
  await fixture.store.start({ auto: true, video: true })
  assert.deepEqual(fixture.log.stillTimes, [T0], 'start confirmation uses request time')
  for (const ms of [1000, 3200]) {
    request = T0 + ms
    fixture.setClock(request)
    const capture = await fixture.store.snap({ source: 'browser', label: String(ms) })
    assert.equal(capture.frame.at, request + 650, 'still GIF uses acquisition time')
    assert.equal(capture.frame.videoRequestedAt, request, 'video uses request time')
  }
  fixture.setClock(T0 + 5400)
  const proof = await fixture.store.finish()
  assert.ok(proof.video, 'both stable video anchors survived the response delay')
  const cut = fixture.log.render[0]
  assert.equal(cut.fromMs, 500)
  assert.equal(cut.toMs, 4400)
  assert.deepEqual(cut.captions?.map(c => c.atMs), [500, 2700])
})

test('review 2: a failed finish keeps the recording, and the retry cuts the video from it', async () => {
  let failPalette = true
  const o: Parameters<typeof setup>[0] = {
    locate: { ok: false, reason: 'miss', score: 0 },
    fake: { override: (c) => (failPalette && c.cmd === 'ffmpeg' && c.args.includes('palettegen=stats_mode=full:max_colors=256') ? { code: 1, stdout: '', stderr: 'boom' } : undefined) },
  }
  const t = await setup(o)
  try {
    const s = await t.store.start({ auto: true, video: true })
    const sdir = path.join(t.store.dir, s.id)
    await t.record()
    await assert.rejects(t.store.finish(), (e: unknown) => e instanceof ProofError && e.code === 'encode_failed')
    assert.ok(existsSync(path.join(sdir, 'screen.mkv')), 'the raw recording stays for a retry')
    assert.ok((await t.store.active())?.video, 'the session still names it')
    failPalette = false
    o.locate = undefined // the page is found this time
    const p = await t.store.finish()
    assert.ok(p.video, 'the retry cut the video')
    assert.equal(t.log.stop, 1, 'the stopped helper is not signalled again')
    assert.ok(!existsSync(sdir))
  } finally {
    await t.cleanup()
  }
})

test('review 2: a bad --out name is refused before the recorder or the video stops', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, video: true })
    await t.record()
    await assert.rejects(t.store.finish({ out: 'bad name!.gif' }), (e: unknown) => e instanceof ProofError && e.code === 'invalid')
    assert.ok(t.alive.has(VIDEO_PID) && t.alive.has(RECORDER_PID), 'both still record')
    assert.deepEqual(t.log.signalled, [])
    assert.ok(existsSync(path.join(t.store.dir, s.id, 'screen.mkv')))
  } finally {
    await t.cleanup()
  }
})

test('review 2: a retry whose recording is gone says the video was lost', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, video: true })
    await t.record()
    t.alive.delete(VIDEO_PID) // the helper stopped by itself
    await writeFile(path.join(t.store.dir, s.id, 'screen.mkv'), '') // and its file is empty
    const p = await t.store.finish()
    assert.equal(p.video, null)
    assert.match(p.warnings?.join('\n') ?? '', /Video was dropped, so the GIF is built from the stills: the recording is missing or unreadable/)
  } finally {
    await t.cleanup()
  }
})

test('review 3: an MP4 beside the copy that is not this proof\'s is never overwritten', async () => {
  const t = await setup()
  try {
    await mkdir(path.join(t.root, 'docs'), { recursive: true })
    await writeFile(path.join(t.root, 'docs', 'menu.mp4'), 'someone else')
    await t.store.start({ auto: true, video: true })
    await t.record()
    const p = await t.store.finish({ out: 'docs/menu.gif' })
    assert.equal(await readFile(path.join(t.root, 'docs', 'menu.mp4'), 'utf8'), 'someone else')
    assert.match(p.warnings?.join('\n') ?? '', /docs\/menu\.mp4 already exists and is not this proof's, so the MP4 was not copied there/)
    assert.equal(JSON.parse(await readFile(path.join(t.store.dir, 'menu.json'), 'utf8')).video.copy, null)
    assert.ok(p.video, 'the MP4 beside the GIF in .orca/gif-proofs is still written')
  } finally {
    await t.cleanup()
  }
})

test('review 4: finish before the first frame leaves the recorder and the video running', async () => {
  const t = await setup()
  try {
    await t.store.start({ auto: true, video: true })
    await assert.rejects(t.store.finish(), (e: unknown) => e instanceof ProofError && e.code === 'no_frames' && /still running/.test(e.message) && /Wait until the picture changes/.test(e.hint ?? ''))
    assert.deepEqual(t.log.signalled, [], 'nothing was stopped')
    const s = await t.store.active()
    assert.equal(s?.recorder?.pid, RECORDER_PID)
    assert.equal(s?.video?.pid, VIDEO_PID)
    assert.ok(existsSync(s!.video!.file))
  } finally {
    await t.cleanup()
  }
})

test('review 5: a video pid that is no longer the helper is never signalled', async () => {
  // The pid now belongs to another process.
  const t = await setup({ isHelper: async () => false })
  try {
    await t.store.start({ auto: true, video: true })
    await t.store.cancel()
    assert.deepEqual(t.log.signalled, [RECORDER_PID], 'cancel: only the recorder')
    await t.store.start({ auto: true, video: true })
    await t.store.start({ auto: true, video: true, force: true })
    assert.ok(!t.log.signalled.includes(VIDEO_PID), 'start --force: not the video pid')
    await t.record()
    const p = await t.store.finish()
    assert.ok(p.video, 'finish reads the stopped recording from disk instead')
    assert.equal(t.log.stop, 0)
    assert.ok(!t.log.signalled.includes(VIDEO_PID), 'finish: not the video pid')
  } finally {
    await t.cleanup()
  }
  // The helper's log says it stopped by itself (max seconds): the pid is not signalled either.
  const u = await setup()
  try {
    const s = await u.store.start({ auto: true, video: true })
    await writeFile(s.video!.log, '{"event":"started"}\n{"event":"stopped","reason":"max_seconds","ok":true}\n')
    await u.store.cancel()
    assert.deepEqual(u.log.signalled, [RECORDER_PID])
  } finally {
    await u.cleanup()
  }
  if (process.platform === 'linux') {
    assert.equal(await defaultIsScreencastHelper(process.pid), false, 'a node process is not the helper')
    assert.equal(await defaultIsScreencastHelper(2 ** 22 + 12345), false, 'no such process')
  }
})

test('review 6: stopVideo ends the helper with a clean stop and keeps the file', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, video: true })
    await t.store.stopVideo(s.id)
    assert.equal(t.log.stop, 1, 'stopped through screencast stop (SIGTERM, waits for the file)')
    assert.ok(!t.alive.has(VIDEO_PID))
    assert.ok(existsSync(s.video!.file), 'the file stays for finish')
    await t.store.stopVideo(s.id)
    assert.equal(t.log.stop, 1, 'a stopped helper is not stopped twice')
    await t.record()
    assert.ok((await t.store.finish()).video, 'finish still cuts the video')
  } finally {
    await t.cleanup()
  }
})
