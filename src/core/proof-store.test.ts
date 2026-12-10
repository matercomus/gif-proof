import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProofStore, ProofError, proofMarkdown, realRun, resolveRoot } from './proof-store.ts'
import { captionLeftText, clockText, finalDelayCs, gifArgs, installHint, paletteArgs, pngSize, prepareArgs, ffmpegProblem } from './ffmpeg.ts'
import type { Proof, ProofStoreOptions } from './types.ts'
import { fakeRun, pngBytes, shot, tempRoot, type FakeOptions } from './test-helpers.ts'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()

test('FFmpeg dependency check rejects older releases and accepts modern or development builds', () => {
  assert.match(ffmpegProblem(0, 'ffmpeg version 6.1.1 Copyright')!, /7.0 or newer/)
  assert.match(ffmpegProblem(0, 'ffmpeg version n5.1.6 Copyright')!, /7.0 or newer/)
  assert.equal(ffmpegProblem(0, 'ffmpeg version 7.0 Copyright'), null)
  assert.equal(ffmpegProblem(0, 'ffmpeg version N-123456-gabcdef Copyright'), null)
  assert.match(ffmpegProblem(127, '')!, /not found/)
  assert.match(ffmpegProblem(1, '')!, /could not run/)
})

test('old FFmpeg is reported by doctor and preserves the session when export is refused', async (t) => {
  const f = await setup({ override: c => c.cmd === 'ffmpeg' && c.args[0] === '-version'
    ? { code: 0, stdout: 'ffmpeg version 6.1.1 Copyright', stderr: '' } : undefined })
  t.after(f.cleanup)
  const pf = await f.store.preflight()
  assert.equal(pf.ffmpeg.ok, false)
  assert.equal(pf.ffmpeg.version, '6.1.1')
  assert.match(pf.ffmpeg.hint!, /7.0 or newer/)
  const s = await f.store.start()
  await f.store.snap({ file: await f.png('input.png') })
  await assert.rejects(f.store.finish(), { code: 'ffmpeg_missing', message: /7.0 or newer/ })
  assert.equal((await f.store.active())?.id, s.id)
})

async function setup(fake: FakeOptions = {}, now = () => T0, extra: Partial<ProofStoreOptions> = {}) {
  const { root, cleanup } = await tempRoot()
  const f = fakeRun(fake)
  const noVideo = { detect: async () => ({ ok: false as const, reason: 'No screen recorder here.' }) }
  const store = createProofStore({ root, run: f.run, now, ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git', screencast: noVideo, ...extra })
  const png = async (name: string, w = 1280, h = 720) => {
    const p = path.join(root, name)
    await writeFile(p, pngBytes(w, h))
    return p
  }
  return { root, store, cleanup, png, ...f }
}

async function rejectsWith(p: Promise<unknown>, code: string, hint?: RegExp) {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof ProofError, `expected ProofError, got ${err}`)
    assert.equal(err.code, code)
    if (hint) assert.match(err.hint ?? '', hint)
    return true
  })
}

test('start creates the session folder, active.json and a self-ignoring folder', async () => {
  const t = await setup({ branch: 'feature/x' })
  try {
    const s = await t.store.start()
    assert.equal(t.store.dir, path.join(t.root, '.gif-proofs'))
    assert.equal(s.branch, 'feature/x')
    assert.equal(s.worktree, t.root)
    assert.deepEqual(s.frames, [])
    assert.equal(await readFile(path.join(t.store.dir, '.gitignore'), 'utf8'), '*\n')
    assert.deepEqual(JSON.parse(await readFile(path.join(t.store.dir, 'active.json'), 'utf8')), { sessionId: s.id })
    assert.ok(existsSync(path.join(t.store.dir, s.id, 'session.json')))
    assert.deepEqual(await t.store.active(), s)
  } finally {
    await t.cleanup()
  }
})

test('start: branch is null when git fails; session_active unless force', async () => {
  const t = await setup({ branch: null })
  try {
    const first = await t.store.start()
    assert.equal(first.branch, null)
    await rejectsWith(t.store.start(), 'session_active', /--force/)
    const second = await t.store.start({ force: true })
    assert.notEqual(second.id, first.id)
    assert.ok(!existsSync(path.join(t.store.dir, first.id)), 'old session discarded')
    assert.equal((await t.store.active())?.id, second.id)
  } finally {
    await t.cleanup()
  }
})

test('snap numbers frames frame-001, frame-002 … and records them', async () => {
  const t = await setup()
  try {
    await t.store.start()
    const a = await t.png('a.png')
    const r1 = await t.store.snap({ file: a, label: 'First' })
    const r2 = await t.store.snap({ file: a })
    const r3 = await t.store.snap({ source: 'file', file: a, label: '  Third\nstep ' })
    assert.deepEqual([r1, r2, r3].map((r) => r.frame.file), ['frame-001.png', 'frame-002.png', 'frame-003.png'])
    assert.deepEqual(r3.frame, { file: 'frame-003.png', label: 'Third step', at: T0, timing: 'acquisition', source: 'file', auto: false })
    assert.equal(r2.frame.label, null)
    const s = await t.store.active()
    assert.equal(s?.frames.length, 3)
    const files = (await readdir(path.join(t.store.dir, s!.id))).sort()
    assert.deepEqual(files, ['frame-001.png', 'frame-002.png', 'frame-003.png', 'session.json'])
  } finally {
    await t.cleanup()
  }
})

test('snap: no_session, autoStart, invalid options', async () => {
  const t = await setup()
  try {
    const a = await t.png('a.png')
    await rejectsWith(t.store.snap({ file: a }), 'no_session', /start/)
    const r = await t.store.snap({ file: a, autoStart: true })
    assert.equal(r.frame.file, 'frame-001.png')
    await rejectsWith(t.store.snap({ source: 'file' }), 'invalid')
    await rejectsWith(t.store.snap({ source: 'browser', file: a }), 'invalid')
    await rejectsWith(t.store.snap({ file: path.join(t.root, 'missing.png') }), 'invalid')
  } finally {
    await t.cleanup()
  }
})

test('snap stores the capture as it is: no ffmpeg call, captions come at finish', async () => {
  const t = await setup({ noFfmpeg: true })
  try {
    await t.store.start()
    const r = await t.store.snap({ file: await t.png('a.png'), label: 'x' })
    assert.deepEqual(r.warnings, [])
    assert.equal(t.of('ffmpeg').length, 0)
    const sdir = path.join(t.store.dir, r.session.id)
    assert.deepEqual((await readdir(sdir)).sort(), ['frame-001.png', 'session.json'])
    // A non-PNG needs ffmpeg to convert it.
    const jpg = path.join(t.root, 'b.jpg')
    await writeFile(jpg, 'not a png')
    await rejectsWith(t.store.snap({ file: jpg }), 'ffmpeg_missing', /install ffmpeg/)
  } finally {
    await t.cleanup()
  }
})

test('caption text: step number, label, local time; sized from the width', () => {
  assert.equal(captionLeftText(2, 'Clicked login', 1280), '02 · Clicked login')
  assert.equal(captionLeftText(7, null, 1280), '07')
  assert.equal(captionLeftText(12, '   ', 1280), '12')
  assert.equal(captionLeftText(null, 'Sign in', 1280), 'Sign in')
  assert.equal(captionLeftText(null, null, 1280), '')
  const long = captionLeftText(1, 'x'.repeat(500), 640)
  assert.ok(long.endsWith('…') && long.length < 80, long)
  assert.equal(clockText(T0), '09:05:07')
})

test('finish caption: fits, pads a bar and draws text from files, never the label in the filter', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const label = "it's 50%: a,b [x] \\ %{pts}"
    await t.store.snap({ file: await t.png('a.png', 1280, 720), label })
    const before = t.calls.length
    await t.store.finish({ keepFrames: true })
    const call = t.calls.slice(before).find((c) => c.args.includes('-vf') && c.args.at(-1) === 'cap-001.png')!
    const vf = call.args[call.args.indexOf('-vf') + 1]
    assert.ok(!vf.includes('50%') && !vf.includes("it's"), 'label stays out of the filter string')
    // 1280 wide is scaled to the default 960: font 20, bar 40, pad 16.
    assert.match(vf, /^scale=960:540:force_original_aspect_ratio=decrease:flags=lanczos,pad=960:540:.*,setsar=1,pad=iw:ih\+40:0:0:color=0x16181d,/)
    assert.match(vf, /drawtext=textfile=cap-001-left\.txt:fontsize=20:expansion=none:/)
    assert.match(vf, /drawtext=textfile=cap-001-right\.txt:.*:x=w-tw-16,format=rgb24$/)
    assert.equal(call.cwd, path.join(t.store.dir, s.id))
    assert.deepEqual(call.args.slice(0, 6), ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'frame-001.png'])
  } finally {
    await t.cleanup()
  }
})

test('finish without drawtext: one warning, frames without a bar, the GIF still builds', async () => {
  const t = await setup({ noDrawtext: true })
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png', 640, 480), label: 'x' })
    await t.store.snap({ file: await t.png('a.png', 640, 480) })
    const proof = await t.store.finish()
    assert.equal(proof.warnings?.length, 1)
    assert.match(proof.warnings![0], /drawtext/)
    assert.match(proof.warnings![0], /\nsudo dnf install ffmpeg|\nbrew install|\nwinget install/)
  } finally {
    await t.cleanup()
  }
})

test('snap converts a non-PNG file with ffmpeg', async () => {
  const t = await setup()
  try {
    await t.store.start()
    const jpg = path.join(t.root, 'b.jpg')
    await writeFile(jpg, 'jpeg bytes')
    const r = await t.store.snap({ file: jpg })
    assert.equal(r.frame.source, 'file')
    const conv = t.of('ffmpeg').find((c) => c.args.includes('-c:v'))!
    assert.equal(conv.args[conv.args.indexOf('-i') + 1], jpg)
  } finally {
    await t.cleanup()
  }
})

test('auto: browser first and its PNG is moved in', async () => {
  const t = await setup()
  try {
    const shot = await t.png('orca-shot.png', 1000, 600)
    const t2 = { ...t }
    const f = fakeRun({ browser: { path: shot } })
    const store = createProofStore({ root: t.root, run: f.run, now: () => T0, ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
    await store.start()
    const r = await store.snap({ caption: false })
    assert.equal(r.frame.source, 'browser')
    assert.deepEqual(f.of('orca').filter((c) => c.args[0] !== 'tab').map((c) => c.args), [['screenshot', '--page', 'p1', '--worktree', `path:${t2.root}`, '--json']])
    assert.ok(!existsSync(shot), 'Orca screenshot moved, not left behind')
    assert.deepEqual(pngSize(await readFile(path.join(store.dir, r.session.id, 'frame-001.png'))), { width: 1000, height: 600 })
  } finally {
    await t.cleanup()
  }
})

test('auto: falls back to window when the browser has no tab', async () => {
  const t = await setup({ browser: { error: 'browser_no_tab' } })
  try {
    await t.store.start()
    const r = await t.store.snap({ label: 'terminal' })
    assert.equal(r.frame.source, 'window')
    // No tab to check, so no browser screenshot is even tried.
    const orca = t.of('orca').map((c) => c.args).filter((a) => a[0] !== 'tab')
    assert.deepEqual(orca[0].slice(0, 5), ['plugin', 'shot', 'local.agent-gif-proof', '--window', '--out'])
    const relative = path.relative(t.store.dir, orca[0][5]).split(path.sep)
    assert.match(relative[0], new RegExp(`^\\.capture-${process.pid}-[A-Za-z0-9]{6}$`))
    assert.deepEqual(relative.slice(1), ['capture.png'])
    assert.equal(orca[0][6], '--json')
  } finally {
    await t.cleanup()
  }
})

test('auto: capture_failed names both reasons and suggests --file; no frame is left', async () => {
  const t = await setup({ browser: { error: 'browser_no_tab' }, window: { error: 'invalid_argument' } })
  try {
    const s = await t.store.start()
    await assert.rejects(t.store.snap(), (err: ProofError) => {
      assert.equal(err.code, 'capture_failed')
      assert.match(err.message, /Browser: browser_no_tab.*Window: invalid_argument/)
      assert.match(err.hint ?? '', /--file/)
      return true
    })
    assert.deepEqual(await readdir(path.join(t.store.dir, s.id)), ['session.json'])
    await rejectsWith(t.store.snap({ source: 'browser' }), 'capture_failed', /--file/)
    // The failed captures did not use up numbers.
    const r = await t.store.snap({ file: await t.png('a.png') })
    assert.equal(r.frame.file, 'frame-001.png')
  } finally {
    await t.cleanup()
  }
})

test('finish: error order no_session, no_frames, ffmpeg_missing (with hint), invalid fps', async () => {
  const t = await setup({ noFfmpeg: true })
  try {
    await rejectsWith(t.store.finish(), 'no_session')
    await t.store.start()
    await rejectsWith(t.store.finish(), 'no_frames')
    await t.store.snap({ file: await t.png('a.png') })
    await rejectsWith(t.store.finish(), 'ffmpeg_missing', /install ffmpeg/)
    await rejectsWith(t.store.finish({ fps: 0 }), 'invalid')
    await rejectsWith(t.store.finish({ fps: 31 }), 'invalid')
    assert.ok(await t.store.active(), 'session survives a failed finish')
  } finally {
    await t.cleanup()
  }
})

test('finish: two ffmpeg passes with the exact arguments, sidecar, cleanup', async () => {
  const t = await setup({ branch: 'main' })
  try {
    const s = await t.store.start()
    await t.store.snap({ file: await t.png('a.png', 1280, 720), label: 'One' })
    await t.store.snap({ file: await t.png('b.png', 1280, 720) })
    await t.store.snap({ file: await t.png('c.png', 1280, 720), label: 'Three' })
    const before = t.calls.length
    const proof = await t.store.finish({ fps: 4, maxWidth: 1280 })
    const ff = t.calls.slice(before).filter((c) => c.cmd === 'ffmpeg' && !c.args.at(-1)!.startsWith('cap-'))
    const prepared = t.calls.slice(before).filter((c) => c.cmd === 'ffmpeg' && c.args.at(-1)!.startsWith('cap-'))
    assert.deepEqual(prepared.map((c) => [c.args[c.args.indexOf('-i') + 1], c.args.at(-1)]), [
      ['frame-001.png', 'cap-001.png'],
      ['frame-002.png', 'cap-002.png'],
      ['frame-003.png', 'cap-003.png'],
    ])
    // Fixed rate keeps the old captions: the frame number, and a label only on its own frame.
    assert.match(prepared[1].args.join(' '), /cap-002-left\.txt/)
    const sdir = path.join(t.store.dir, s.id)
    assert.deepEqual(ff.map((c) => c.args), [
      ['-version'],
      ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '4', '-start_number', '1', '-i', 'cap-%03d.png',
        '-vf', 'palettegen=stats_mode=full:max_colors=256', '-frames:v', '1', '-update', '1', 'palette.png'],
      ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '4', '-start_number', '1', '-i', 'cap-%03d.png',
        '-i', 'palette.png', '-filter_complex', '[0:v][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle',
        '-loop', '0', '-final_delay', '125', '-f', 'gif', path.join(t.store.dir, '.proof-20261204-090507.gif.partial')],
    ])
    assert.equal(ff[1].cwd, sdir)
    assert.equal(ff[2].cwd, sdir)
    const expected: Proof = {
      id: 'proof-20261204-090507',
      path: path.join(t.store.dir, 'proof-20261204-090507.gif'),
      embedPath: '.gif-proofs/proof-20261204-090507.gif',
      createdAt: T0,
      worktree: t.root,
      worktreeName: path.basename(t.root),
      branch: 'main',
      frameCount: 3,
      fps: 4,
      durationMs: 2 * 250 + 1250,
      width: 1280,
      height: 720, // the fake ffmpeg copies frames; the real bar height is covered by the integration test
      bytes: (await stat(path.join(t.store.dir, 'proof-20261204-090507.gif'))).size,
      labels: ['One', 'Three'],
      sessionId: s.id,
      video: null,
    }
    assert.deepEqual(proof, expected)
    assert.equal(proofMarkdown(proof), '![GIF proof: One](.gif-proofs/proof-20261204-090507.gif)')
    assert.ok(!existsSync(sdir), 'frames deleted')
    assert.ok(!existsSync(path.join(t.store.dir, 'active.json')))
    assert.equal(await t.store.active(), null)
    const side = JSON.parse(await readFile(path.join(t.store.dir, `${proof.id}.json`), 'utf8'))
    assert.equal(side.bytes, undefined, 'bytes is read from disk, not stored')
    assert.equal(side.path, undefined)
    assert.deepEqual(await t.store.list(), [proof])
  } finally {
    await t.cleanup()
  }
})

test('finish with real timing: frames hold their real time, captions stay, cursor drawn from the pointer', async () => {
  let clock = T0
  let picture = 0
  const scripts: string[] = []
  const lefts: string[] = []
  const t = await setup({
    browserImage: () => shot(picture),
    page: () => ({ url: 'http://x/login', title: 'Sign in' }),
    override: async (c) => {
      if (c.cmd !== 'ffmpeg') return undefined
      const at = (f: string) => path.join(c.cwd ?? '.', f)
      if (c.args.includes('-/filter_complex')) scripts.push(await readFile(at(c.args[c.args.indexOf('-/filter_complex') + 1]), 'utf8'))
      const vf = c.args[c.args.indexOf('-vf') + 1] ?? ''
      const left = /textfile=(cap-\d+-left\.txt)/.exec(vf)
      if (left) lefts.push(await readFile(at(left[1]), 'utf8'))
      return undefined
    },
  }, () => clock)
  try {
    const s = await t.store.start()
    await t.store.autoSnap({ source: 'browser' }) // labelled with the page title
    clock += 250
    picture = 50
    await t.store.autoSnap({ source: 'browser' })
    clock += 5000 // 5 s of nothing: cut to 1.5 s
    picture = 100
    await t.store.snap({ source: 'browser', label: 'Clicked' })
    // The pointer: one click 50 ms before the last frame, in a 1280 px wide page.
    const file = path.join(t.store.dir, s.id, 'session.json')
    const session = JSON.parse(await readFile(file, 'utf8'))
    session.pointer = [{ kind: 'click', x: 400, y: 200, at: T0 + 5200, viewport: { width: 1280, height: 720 } }]
    await writeFile(file, JSON.stringify(session))

    const before = t.calls.length
    const proof = await t.store.finish()
    assert.equal(proof.fps, 0, 'real timing')
    assert.equal(proof.durationMs, 250 + 1500 + 2000)
    assert.equal(proof.frameCount, 3)
    assert.deepEqual(lefts, ['Sign in', 'Sign in', 'Clicked'], 'a label stays until the next one, with no step number')

    const ff = t.calls.slice(before).filter((c) => c.cmd === 'ffmpeg' && c.args.includes('concat'))
    assert.equal(ff.length, 2, 'palette pass and GIF pass')
    const inputs = (c: { args: string[] }) => c.args.filter((_, i) => c.args[i - 1] === '-i')
    assert.deepEqual(inputs(ff[0]), ['timeline.ffconcat', 'cursor.png', ...[0, 1, 2, 3, 4, 5, 6].map((k) => `ring-${k}.png`)])
    assert.deepEqual(ff[1].args.slice(ff[1].args.indexOf('-/filter_complex'), -1), ['-/filter_complex', 'gif.filter', '-fps_mode', 'vfr', '-loop', '0', '-final_delay', '166', '-f', 'gif'], 'the last entry runs from the ring end (2.09 s) to 3.75 s')
    // The fake copies the first input to the output, so the GIF holds the concat list.
    const list = await readFile(proof.path, 'utf8')
    assert.match(list, /^ffconcat version 1\.0\nfile 'cap-001\.png'\noption framerate 100\nduration 0\.25\n/)
    const total = [...list.matchAll(/duration (\d+\.\d+)/g)].reduce((a, m) => a + Math.round(Number(m[1]) * 100), 0)
    assert.equal(total * 10, proof.durationMs)
    // The click lands on the GIF timeline at 250 + 4950 * 1500 / 5000 ms: 1.74 s, at (300, 150).
    assert.equal(scripts.length, 2)
    assert.match(scripts[0], /gte\(t,1\.7395\)\*lt\(t,1\.7895\)\*\d+/)
    assert.match(scripts[0], /\[r6\]\[1:v\]overlay=x='\d+\+-?\d+\*\(gte\(t,1\.7395\)/)
    assert.ok(scripts[0].endsWith('[v]palettegen=stats_mode=full:max_colors=256\n'))
    assert.match(scripts[1], /\[v\]\[9:v\]paletteuse=/)
    assert.deepEqual((await readdir(path.join(t.store.dir))).filter((n) => n.startsWith('20')), [], 'session gone after finish')

    // --no-cursor: same timing, no overlay inputs.
    await t.store.start()
    await t.store.autoSnap({ source: 'browser' })
    const sid = (await t.store.active())!.id
    const f2 = path.join(t.store.dir, sid, 'session.json')
    const s2 = JSON.parse(await readFile(f2, 'utf8'))
    s2.pointer = session.pointer
    await writeFile(f2, JSON.stringify(s2))
    const mark = t.calls.length
    const p2 = await t.store.finish({ cursor: false })
    assert.equal(p2.durationMs, 2000)
    const plain = t.calls.slice(mark).filter((c) => c.args.includes('concat'))
    assert.deepEqual(plain.map(inputs), [['timeline.ffconcat'], ['timeline.ffconcat', 'palette.png']])
    assert.ok(plain[1].args.includes('[0:v][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle'))
  } finally {
    await t.cleanup()
  }
})

test('finish: no cursor for window frames, and a warning over 10 MB', async () => {
  const t = await setup({
    windowImage: () => shot(0),
    browser: { error: 'browser_no_tab' },
    override: async (c) => {
      if (c.cmd === 'ffmpeg' && c.args.includes('gif')) {
        await writeFile(path.resolve(c.cwd ?? '.', c.args.at(-1)!), Buffer.alloc(11 * 1024 * 1024))
        return { code: 0, stdout: '', stderr: '' }
      }
      return undefined
    },
  })
  try {
    const s = await t.store.start()
    await t.store.autoSnap()
    const file = path.join(t.store.dir, s.id, 'session.json')
    const session = JSON.parse(await readFile(file, 'utf8'))
    session.pointer = [{ kind: 'click', x: 1, y: 1, at: T0, viewport: { width: 100, height: 100 } }]
    await writeFile(file, JSON.stringify(session))
    const before = t.calls.length
    const proof = await t.store.finish()
    assert.ok(!t.calls.slice(before).some((c) => c.args.includes('cursor.png')), 'pointer positions only fit browser pictures')
    assert.equal(proof.warnings?.length, 1)
    assert.match(proof.warnings![0], /11\.0 MB|over 10 MB/)
  } finally {
    await t.cleanup()
  }
})

test('finish: frames of other sizes are fitted to the first frame, all scaled to maxWidth', async () => {
  const t = await setup()
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png', 1600, 1000) })
    await t.store.snap({ file: await t.png('b.png', 400, 900) })
    const before = t.calls.length
    await t.store.finish({ maxWidth: 800 })
    const prep = t.calls.slice(before).filter((c) => c.args.at(-1)!.startsWith('cap-'))
    assert.equal(prep.length, 2)
    const vf = prep[1].args[prep[1].args.indexOf('-vf') + 1]
    assert.match(vf, /^scale=800:500:force_original_aspect_ratio=decrease:flags=lanczos,pad=800:500:\(ow-iw\)\/2:\(oh-ih\)\/2:color=0x16181d,setsar=1,/)
    assert.deepEqual(
      prepareArgs({ input: 'a.png', output: 'b.png', width: 10, height: 8, caption: null }),
      ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'a.png', '-vf', 'scale=10:8:force_original_aspect_ratio=decrease:flags=lanczos,pad=10:8:(ow-iw)/2:(oh-ih)/2:color=0x16181d,setsar=1,format=rgb24', '-frames:v', '1', '-update', '1', 'b.png']
    )
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png', 640, 480) })
    const small = t.calls.length
    await t.store.finish()
    assert.match(t.calls.slice(small).find((c) => c.args.at(-1) === 'cap-001.png')!.args.join(' '), /scale=640:480:/, 'narrower than maxWidth: not scaled up')
    await assert.rejects(t.store.finish({ maxWidth: 10 }), (e: ProofError) => e.code === 'invalid')
  } finally {
    await t.cleanup()
  }
})

test('finish: default names get -2, -3 on a clash; keepFrames keeps the session folder', async () => {
  const t = await setup()
  try {
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const s = await t.store.start()
      await t.store.snap({ file: await t.png('a.png') })
      const p = await t.store.finish({ keepFrames: i === 2 })
      ids.push(p.id)
      assert.equal(existsSync(path.join(t.store.dir, s.id)), i === 2)
    }
    assert.deepEqual(ids, ['proof-20261204-090507', 'proof-20261204-090507-2', 'proof-20261204-090507-3'])
    assert.equal(await t.store.active(), null)
  } finally {
    await t.cleanup()
  }
})

test('finish: out names the GIF; a folder part also copies it and embedPath points at the copy', async () => {
  const t = await setup()
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    const p1 = await t.store.finish({ out: 'login-flow' })
    assert.equal(p1.id, 'login-flow')
    assert.equal(p1.path, path.join(t.store.dir, 'login-flow.gif'))
    assert.equal(p1.embedPath, '.gif-proofs/login-flow.gif')

    await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    const p2 = await t.store.finish({ out: 'docs/proofs/settings.gif' })
    assert.equal(p2.id, 'settings')
    assert.equal(p2.path, path.join(t.store.dir, 'settings.gif'))
    assert.equal(p2.embedPath, 'docs/proofs/settings.gif')
    assert.deepEqual(await readFile(path.join(t.root, 'docs/proofs/settings.gif')), await readFile(p2.path))

    await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    await rejectsWith(t.store.finish({ out: '../evil name.gif' }), 'invalid')
    await rejectsWith(t.store.finish({ out: '.hidden.gif' }), 'invalid')

    await t.store.remove('settings')
    assert.ok(!existsSync(path.join(t.root, 'docs/proofs/settings.gif')), 'remove deletes the copy too')
  } finally {
    await t.cleanup()
  }
})

test('finish keeps the GIF and sidecar when ffmpeg fails, and the session too', async () => {
  const t = await setup({ override: (c) => (c.cmd === 'ffmpeg' && c.args.includes('-filter_complex') ? { code: 1, stdout: '', stderr: 'boom\nreal reason' } : undefined) })
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    await assert.rejects(t.store.finish(), (e: ProofError) => e.code === 'encode_failed' && /real reason/.test(e.message))
    assert.ok(await t.store.active())
    assert.deepEqual((await readdir(t.store.dir)).filter((n) => n.endsWith('.gif') || n.includes('partial')), [])
  } finally {
    await t.cleanup()
  }
})

test('list: newest first, skips sidecars whose GIF is gone; remove: not_found', async () => {
  let clock = T0
  const t = await setup({}, () => clock)
  try {
    for (const name of ['old', 'mid', 'new']) {
      await t.store.start()
      await t.store.snap({ file: await t.png('a.png'), label: name })
      await t.store.finish({ out: name })
      clock += 60_000
    }
    assert.deepEqual((await t.store.list()).map((p) => p.id), ['new', 'mid', 'old'])
    await rm(path.join(t.store.dir, 'mid.gif'))
    assert.deepEqual((await t.store.list()).map((p) => p.id), ['new', 'old'])
    await t.store.remove('new')
    assert.deepEqual((await t.store.list()).map((p) => p.id), ['old'])
    assert.ok(!existsSync(path.join(t.store.dir, 'new.json')))
    await rejectsWith(t.store.remove('nope'), 'not_found')
    await rejectsWith(t.store.remove('../x'), 'invalid')
  } finally {
    await t.cleanup()
  }
})

test('cancel drops the session and frames; no error without one', async () => {
  const t = await setup()
  try {
    await t.store.cancel()
    const s = await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    await t.store.cancel()
    assert.equal(await t.store.active(), null)
    assert.ok(!existsSync(path.join(t.store.dir, s.id)))
  } finally {
    await t.cleanup()
  }
})

test('the file system is the only state: a second store sees the first one’s session', async () => {
  const t = await setup()
  try {
    await t.store.start()
    const other = createProofStore({ root: t.root, run: t.run, now: () => T0 })
    await other.snap({ file: await t.png('a.png') })
    assert.equal((await t.store.active())?.frames.length, 1)
  } finally {
    await t.cleanup()
  }
})

test('concurrent snaps get distinct numbers', async () => {
  const t = await setup()
  try {
    await t.store.start()
    const a = await t.png('a.png')
    const rs = await Promise.all([1, 2, 3, 4].map(() => t.store.snap({ file: a })))
    assert.deepEqual(rs.map((r) => r.frame.file).sort(), ['frame-001.png', 'frame-002.png', 'frame-003.png', 'frame-004.png'])
    assert.equal((await t.store.active())?.frames.length, 4)
  } finally {
    await t.cleanup()
  }
})

test('preflight: ffmpeg version, drawtext, orca; hint when ffmpeg is missing', async () => {
  const ok = await setup()
  const missing = await setup({ noFfmpeg: true, orcaStatus: false })
  const noText = await setup({ noDrawtext: true })
  try {
    assert.deepEqual(await ok.store.preflight(), {
      screencast: { ok: false, backend: null, reason: 'No screen recorder here.' },
      ffmpeg: { ok: true, version: '7.1-test', drawtext: true, hint: null },
      orca: { ok: true },
    })
    const m = await missing.store.preflight()
    assert.equal(m.ffmpeg.ok, false)
    assert.equal(m.ffmpeg.drawtext, false)
    assert.equal(m.ffmpeg.hint, installHint())
    assert.equal(m.orca.ok, false)
    assert.equal((await noText.store.preflight()).ffmpeg.drawtext, false)
  } finally {
    await ok.cleanup()
    await missing.cleanup()
    await noText.cleanup()
  }
})

test('install hints per platform: one command per line', () => {
  assert.deepEqual(installHint('linux').split('\n').map((l) => l.split('#')[0].trim()), [
    'sudo dnf install ffmpeg',
    'sudo apt install ffmpeg',
    'export ORCA_GIF_PROOF_FFMPEG=/path/to/ffmpeg',
  ])
  assert.equal(installHint('darwin').split('\n')[0], 'brew install ffmpeg-full')
  assert.equal(installHint('win32').split('\n')[0], 'winget install --id Gyan.FFmpeg --exact')
})

test('ffmpeg builders: hold the last frame, palette pass shape', () => {
  assert.equal(finalDelayCs(2), 150)
  assert.equal(finalDelayCs(0.5), 400)
  assert.deepEqual(paletteArgs({ fps: 2, palette: 'p.png' }).slice(-7), ['-vf', 'palettegen=stats_mode=full:max_colors=256', '-frames:v', '1', '-update', '1', 'p.png'])
  assert.ok(gifArgs({ fps: 2, palette: 'p.png', output: 'o.gif' }).includes('-final_delay'))
})

test('proofMarkdown escapes brackets and wraps paths with spaces', () => {
  const p = { id: 'x', labels: ['a [b]'], embedPath: 'docs/my proofs/x.gif' } as Proof
  assert.equal(proofMarkdown(p), '![GIF proof: a \\[b\\]](<docs/my proofs/x.gif>)')
  assert.equal(proofMarkdown({ ...p, labels: [], embedPath: 'x.gif' }), '![GIF proof: x](x.gif)')
})

test('resolveRoot: git toplevel, cwd outside a repo, Orca selector', async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const git = fakeRun({ override: (c) => (c.cmd === 'git' ? { code: 0, stdout: '/repo/top\n', stderr: '' } : undefined) })
    assert.equal(await resolveRoot({ cwd: root, run: git.run }), path.resolve('/repo/top'))
    assert.deepEqual(git.calls[0], { cmd: 'git', args: ['rev-parse', '--show-toplevel'], cwd: root })
    assert.equal(await resolveRoot({ cwd: root, run: fakeRun().run }), root)
    const orca = fakeRun({ worktreeShow: '/wt/a' })
    assert.equal(await resolveRoot({ cwd: root, worktree: 'branch:a', run: orca.run, orcaBin: 'orca' }), path.resolve('/wt/a'))
    assert.deepEqual(orca.calls[0].args, ['worktree', 'show', '--worktree', 'branch:a', '--json'])
    await rejectsWith(resolveRoot({ cwd: root, worktree: 'branch:zz', run: fakeRun().run, orcaBin: 'orca' }), 'not_found')
  } finally {
    await cleanup()
  }
})

test('realRun resolves 127 for a missing command and never rejects', async () => {
  const r = await realRun('definitely-not-a-command-xyz', [])
  assert.equal(r.code, 127)
  const n = await realRun(process.execPath, ['-e', 'process.stdout.write("hi"); process.exit(3)'])
  assert.deepEqual(n, { code: 3, stdout: 'hi', stderr: n.stderr })
})

// ------------------------------------------------------------- real ffmpeg

function hasCmd(cmd: string): boolean {
  try {
    execFileSync(cmd, ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const realFfmpeg = hasCmd('ffmpeg') && hasCmd('ffprobe')

test('integration: three lavfi frames become a captioned GIF', { skip: !realFfmpeg && 'ffmpeg or ffprobe not installed' }, async () => {
  const { root, cleanup } = await tempRoot()
  try {
    const src = path.join(root, 'src')
    await mkdir(src)
    const sources = ['testsrc2=size=320x240', 'smptebars=size=320x240', 'color=c=0x3366cc:size=200x300']
    const files = sources.map((s, i) => {
      const f = path.join(src, `f${i}.png`)
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', s, '-frames:v', '1', f])
      return f
    })
    const store = createProofStore({ root, run: realRun, ffmpegBin: 'ffmpeg', orcaBin: 'orca-not-needed', gitBin: 'git' })
    const s = await store.start()
    for (const [i, f] of files.entries()) await store.snap({ file: f, label: `Step ${i + 1}` })
    const proof = await store.finish({ fps: 2 })
    const drawtext = (await store.preflight()).ffmpeg.drawtext
    const bar = drawtext ? 24 : 0
    assert.equal(proof.warnings?.length ?? 0, drawtext ? 0 : 1)
    assert.equal(proof.width, 320)
    assert.equal(proof.height, 240 + bar)
    const probe = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'json', proof.path], { encoding: 'utf8' })
    const stream = JSON.parse(probe).streams[0]
    assert.deepEqual({ w: stream.width, h: stream.height, n: Number(stream.nb_read_frames) }, { w: 320, h: 240 + bar, n: 3 })
    assert.ok(!existsSync(path.join(store.dir, s.id)), 'PNG frames are gone')
    assert.ok(!existsSync(path.join(store.dir, 'active.json')))
    assert.ok(proof.bytes > 0)
  } finally {
    await cleanup()
  }
})

test('review 1: finish ignores stored pointer events from before the session started', async () => {
  let clock = T0
  let picture = 0
  const t = await setup({ browserImage: () => shot(picture), page: () => null }, () => clock)
  try {
    const s = await t.store.start()
    await t.store.autoSnap({ source: 'browser' })
    clock += 2000
    picture = 100
    await t.store.autoSnap({ source: 'browser' })
    // Stored by an older version that did not filter: one click from a minute before the start.
    const file = path.join(t.store.dir, s.id, 'session.json')
    const session = JSON.parse(await readFile(file, 'utf8'))
    session.pointer = [{ kind: 'click', x: 10, y: 10, at: T0 - 60_000, viewport: { width: 1280, height: 720 } }]
    await writeFile(file, JSON.stringify(session))
    const before = t.calls.length
    await t.store.finish()
    const gifPass = t.calls.slice(before).filter((c) => c.cmd === 'ffmpeg' && c.args.includes('concat'))
    assert.ok(gifPass.length > 0)
    assert.ok(gifPass.every((c) => !c.args.includes('cursor.png')), 'no cursor or ring from the stale click')
  } finally {
    await t.cleanup()
  }
})

test('review 3: --out outside the worktree is refused; a sidecar copy outside it is never deleted', async () => {
  const t = await setup()
  const outside = await tempRoot()
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png') })
    for (const out of ['../other/x.gif', path.join(outside.root, 'x.gif')]) {
      await rejectsWith(t.store.finish({ out }), 'invalid', /inside the worktree/)
    }
    assert.ok(await t.store.active(), 'the session is untouched')
    const p = await t.store.finish({ out: 'kept' })
    // A hand-edited (or old) sidecar names files outside the root.
    const victim = path.join(outside.root, 'victim.gif')
    const victimMp4 = path.join(outside.root, 'victim.mp4')
    await writeFile(victim, 'x')
    await writeFile(victimMp4, 'x')
    const side = path.join(t.store.dir, 'kept.json')
    const j = JSON.parse(await readFile(side, 'utf8'))
    j.copy = path.relative(t.root, victim)
    j.video = { file: 'kept.mp4', copy: victimMp4, fps: 30, durationMs: 1, width: 2, height: 2 }
    await writeFile(side, JSON.stringify(j))
    // Same-name finish, then remove: neither deletes outside the root.
    await t.store.start()
    await t.store.snap({ file: await t.png('b.png') })
    await t.store.finish({ out: 'kept' })
    await writeFile(side, JSON.stringify(j))
    await t.store.remove(p.id)
    assert.ok(existsSync(victim) && existsSync(victimMp4), 'files outside the worktree survive')
    assert.ok(!existsSync(path.join(t.store.dir, 'kept.gif')))
  } finally {
    await t.cleanup()
    await outside.cleanup()
  }
})

test('CJK caption font files survive concurrent preparation but not failure or retry', async () => {
  let source = ''
  let failFrame = true
  let concurrent = 0
  let peak = 0
  const used = new Set<string>()
  const t = await setup({
    override: async (c) => {
      if (c.cmd === 'fc-match') return { code: 0, stdout: source, stderr: '' }
      const vf = c.args[c.args.indexOf('-vf') + 1] ?? ''
      if (c.cmd === 'ffmpeg' && vf.includes('drawtext')) {
        const font = /:fontfile=([^:]+):/.exec(vf)?.[1]
        assert.ok(font && /^\.drawtext-font-[A-Za-z0-9]+\/face$/.test(font), vf)
        assert.ok(!used.has(font), 'each frame has an independent font scratch path')
        used.add(font)
        assert.ok(!vf.includes(source) && !vf.includes('中文'))
        concurrent++
        peak = Math.max(peak, concurrent)
        // Async IO allows the other frame workers to prepare their own links concurrently.
        assert.equal(await readFile(path.join(c.cwd!, font), 'utf8'), 'fake font')
        const output = c.args.at(-1)!
        const label = output.replace(/\.png$/, '-left.txt')
        assert.match(await readFile(path.join(c.cwd!, label), 'utf8'), /^0[1-5] · 中文 login$/)
        concurrent--
        if (failFrame && output === 'cap-002.png') throw new Error('synthetic preparation IO failure')
      }
      if (c.cmd === 'ffmpeg' && vf.includes('palettegen')) {
        assert.ok(!(await readdir(c.cwd!)).some(n => n.startsWith('.drawtext-font-') || /-left\.txt$|-right\.txt$/.test(n)))
      }
    },
  })
  try {
    source = path.join(t.root, "font [with space]'s.ttf")
    await writeFile(source, 'fake font')
    const s = await t.store.start()
    const file = await t.png('a.png')
    for (let i = 0; i < 5; i++) await t.store.snap({ file, label: '中文 login' })
    await rejectsWith(t.store.finish({ fps: 1 }), 'encode_failed')
    const sdir = path.join(t.store.dir, s.id)
    assert.ok(!(await readdir(sdir)).some(n => n.startsWith('.drawtext-font-')))
    assert.equal(used.size, 5)
    assert.ok(peak > 1, 'caption preparation overlapped')
    failFrame = false
    await t.store.finish({ fps: 1, keepFrames: true })
    assert.equal(used.size, 10)
    assert.ok(!(await readdir(sdir)).some(n => n.startsWith('.drawtext-font-')))
    assert.equal(await readFile(source, 'utf8'), 'fake font')
  } finally {
    await t.cleanup()
  }
})

test('CJK font scratch is cleaned before drawtext-missing retry', async () => {
  let source = ''
  let withFont = 0
  let withoutFont = 0
  const t = await setup({
    override: async (c) => {
      if (c.cmd === 'fc-match') return { code: 0, stdout: source, stderr: '' }
      if (c.cmd === 'ffmpeg' && /^cap-\d+\.png$/.test(c.args.at(-1) ?? '')) {
        const vf = c.args[c.args.indexOf('-vf') + 1]
        if (vf.includes('drawtext')) {
          withFont++
          const font = /:fontfile=([^:]+):/.exec(vf)?.[1]
          assert.ok(font)
          assert.equal(await readFile(path.join(c.cwd!, font), 'utf8'), 'fake font')
          return { code: 1, stdout: '', stderr: "No such filter: 'drawtext'" }
        }
        withoutFont++
        assert.ok(!(await readdir(c.cwd!)).some(n => n.startsWith('.drawtext-font-')))
      }
    },
  })
  try {
    source = path.join(t.root, 'font.ttf')
    await writeFile(source, 'fake font')
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png'), label: '中文' })
    await t.store.snap({ file: await t.png('b.png'), label: '中文' })
    const proof = await t.store.finish({ fps: 1 })
    assert.match(proof.warnings![0], /drawtext/)
    assert.equal(withFont, 1)
    assert.equal(withoutFont, 2)
  } finally {
    await t.cleanup()
  }
})

test('integration: fixed-rate bilingual GIF captions contain actual distinct CJK glyphs and step numbers', { skip: !realFfmpeg }, async (t) => {
  const filters = await realRun('ffmpeg', ['-hide_banner', '-filters'])
  const fonts = await realRun('fc-list', [':charset=4e2d 7530'])
  if (!/^\s*\S+\s+drawtext\s/m.test(filters.stdout) || fonts.code !== 0 || !fonts.stdout.trim()) {
    t.skip('drawtext or discoverable CJK font unavailable')
    return
  }
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const source = path.join(root, 'source.png')
  const width = 640
  const height = 120
  const r = await realRun('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=gray:s=${width}x${height}`, '-frames:v', '1', '-update', '1', source])
  assert.equal(r.code, 0, r.stderr)
  const store = createProofStore({ root, run: realRun, now: () => T0, ffmpegBin: 'ffmpeg' })
  async function render(label: string) {
    await store.start()
    await store.snap({ file: source, label })
    const proof = await store.finish({ fps: 1 })
    assert.equal(proof.width, width)
    assert.ok(proof.height > height)
    const raw = path.join(root, 'output.rgba')
    const result = await realRun('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', proof.path, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', raw])
    assert.equal(result.code, 0, result.stderr)
    const pixels = await readFile(raw)
    const mask = (left: number, right: number) => {
      const values: boolean[] = []
      for (let y = height; y < proof.height; y++) {
        for (let x = left; x < right; x++) {
          values.push(pixels[(y * width + x) * 4] > 80)
        }
      }
      return values
    }
    return { numberMask: mask(10, 24), labelMask: mask(35, 150) }
  }
  const a = await render('中 login')
  const b = await render('田 login')
  assert.ok(a.numberMask.some(Boolean), 'fixed-rate step number was painted')
  assert.deepEqual(a.numberMask, b.numberMask, 'same visible step number')
  assert.ok(a.labelMask.some(Boolean) && b.labelMask.some(Boolean))
  assert.notDeepEqual(a.labelMask, b.labelMask, 'different CJK glyphs, not identical missing-glyph boxes')
})

test('finish preserves the lag mapping for a legacy frame but moves the cursor forward after acquisition-clock frames', async () => {
  let clock = T0
  let picture = 0
  const scripts: string[] = []
  const t = await setup({
    browserImage: () => shot(picture),
    page: () => null,
    override: async c => {
      if (c.cmd === 'ffmpeg' && c.args.includes('-/filter_complex')) {
        scripts.push(await readFile(path.join(c.cwd!, c.args[c.args.indexOf('-/filter_complex') + 1]), 'utf8'))
      }
      return undefined
    },
  }, () => clock)
  try {
    const s = await t.store.start()
    await t.store.autoSnap({ source: 'browser' })
    clock += 2000
    picture = 100
    await t.store.autoSnap({ source: 'browser' })
    clock += 2000
    picture = 200
    await t.store.autoSnap({ source: 'browser' })
    const meta = path.join(t.store.dir, s.id, 'session.json')
    const stored = JSON.parse(await readFile(meta, 'utf8'))
    // Simulate a session resumed from origin/main: the middle frame predates the
    // acquisition timestamp marker, while the final capture uses the new clock.
    delete stored.frames[1].timing
    stored.pointer = [
      { kind: 'click', x: 100, y: 200, at: T0 + 2200, viewport: { width: 1280, height: 720 } },
      { kind: 'click', x: 500, y: 300, at: T0 + 4200, viewport: { width: 1280, height: 720 } },
    ]
    await writeFile(meta, JSON.stringify(stored))
    assert.deepEqual((await t.store.active())!.frames.map(f => f.timing), ['acquisition', undefined, 'acquisition'])
    const proof = await t.store.finish()
    assert.equal(proof.durationMs, 5000)
    assert.equal(scripts.length, 2)
    assert.match(scripts[0], /gte\(t,1\.4895\)/, 'old frame uses the start-clock correction')
    assert.match(scripts[0], /gte\(t,3\.1995\)/, 'new frame does not move the later click backwards')
    assert.match(scripts[0], /\[1:v\]overlay=x=/, 'moving cursor remains rendered')
  } finally {
    await t.cleanup()
  }
})
