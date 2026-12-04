import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProofStore, ProofError, proofMarkdown, realRun, resolveRoot } from './proof-store.ts'
import { captionLeftText, clockText, finalDelayCs, gifArgs, installHint, normalizeArgs, paletteArgs, pngSize } from './ffmpeg.ts'
import type { Proof } from './types.ts'
import { fakeRun, pngBytes, tempRoot, type FakeOptions } from './test-helpers.ts'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()

async function setup(fake: FakeOptions = {}, now = () => T0) {
  const { root, cleanup } = await tempRoot()
  const f = fakeRun(fake)
  const store = createProofStore({ root, run: f.run, now, ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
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
    assert.equal(t.store.dir, path.join(t.root, '.orca', 'gif-proofs'))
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
    assert.deepEqual(r3.frame, { file: 'frame-003.png', label: 'Third step', at: T0, source: 'file', captioned: true, auto: false })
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

test('snap caption: pads a bar and draws text from files, never the label in the filter', async () => {
  const t = await setup()
  try {
    await t.store.start()
    const label = "it's 50%: a,b [x] \\ %{pts}"
    await t.store.snap({ file: await t.png('a.png', 1280, 720), label })
    const call = t.of('ffmpeg').find((c) => c.args.includes('-vf'))!
    const vf = call.args[call.args.indexOf('-vf') + 1]
    assert.ok(!vf.includes('50%') && !vf.includes("it's"), 'label stays out of the filter string')
    assert.match(vf, /^pad=iw:ih\+54:0:0:color=0x16181d,/)
    assert.match(vf, /drawtext=textfile=raw-001-left\.txt:fontsize=27:expansion=none:/)
    assert.match(vf, /drawtext=textfile=raw-001-right\.txt:.*:x=w-tw-22$/)
    assert.equal(call.cwd, path.join(t.store.dir, (await t.store.active())!.id))
    assert.deepEqual(call.args.slice(0, 6), ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'raw-001.png'])
    assert.equal(call.args.at(-1), 'frame-001.png')
  } finally {
    await t.cleanup()
  }
})

test('caption text: step number, label, local time; sized from the width', () => {
  assert.equal(captionLeftText(2, 'Clicked login', 1280), '02 · Clicked login')
  assert.equal(captionLeftText(7, null, 1280), '07')
  assert.equal(captionLeftText(12, '   ', 1280), '12')
  const long = captionLeftText(1, 'x'.repeat(500), 640)
  assert.ok(long.endsWith('…') && long.length < 80, long)
  assert.equal(clockText(T0), '09:05:07')
})

test('snap: no caption with caption:false; warning and uncaptioned frame when drawtext is missing', async () => {
  const t = await setup({ noDrawtext: true })
  try {
    await t.store.start()
    const a = await t.png('a.png')
    const plain = await t.store.snap({ file: a, caption: false })
    assert.equal(plain.frame.captioned, false)
    assert.deepEqual(plain.warnings, [])
    const r = await t.store.snap({ file: a, label: 'x' })
    assert.equal(r.frame.captioned, false)
    assert.equal(r.warnings.length, 1)
    assert.match(r.warnings[0], /drawtext/)
    const sdir = path.join(t.store.dir, r.session.id)
    assert.deepEqual((await readdir(sdir)).sort(), ['frame-001.png', 'frame-002.png', 'session.json'])
  } finally {
    await t.cleanup()
  }
})

test('snap without ffmpeg keeps the frame uncaptioned with an install hint', async () => {
  const t = await setup({ noFfmpeg: true })
  try {
    await t.store.start()
    const r = await t.store.snap({ file: await t.png('a.png') })
    assert.equal(r.frame.captioned, false)
    assert.match(r.warnings[0], /ffmpeg was not found.*Install ffmpeg/)
    // A non-PNG needs ffmpeg to convert it.
    const jpg = path.join(t.root, 'b.jpg')
    await writeFile(jpg, 'not a png')
    await rejectsWith(t.store.snap({ file: jpg }), 'ffmpeg_missing', /Install ffmpeg/)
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
    const r = await t.store.snap({ file: jpg, caption: false })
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
    assert.deepEqual(f.of('orca').map((c) => c.args), [['screenshot', '--worktree', `path:${t2.root}`, '--json']])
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
    const orca = t.of('orca').map((c) => c.args)
    assert.equal(orca[0][0], 'screenshot')
    const sdir = path.join(t.store.dir, r.session.id)
    assert.deepEqual(orca[1].slice(0, 5), ['plugin', 'shot', 'local.agent-gif-proof', '--window', '--out'])
    assert.match(orca[1][5], new RegExp(`^${sdir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/tick-[0-9a-f]+\\.png$`))
    assert.equal(orca[1][6], '--json')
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
    await rejectsWith(t.store.finish(), 'ffmpeg_missing', /Install ffmpeg/)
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
    const proof = await t.store.finish({ fps: 4 })
    const ff = t.calls.slice(before).filter((c) => c.cmd === 'ffmpeg')
    const sdir = path.join(t.store.dir, s.id)
    assert.deepEqual(ff.map((c) => c.args), [
      ['-version'],
      ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '4', '-start_number', '1', '-i', 'frame-%03d.png',
        '-vf', 'palettegen=stats_mode=full:max_colors=256', '-frames:v', '1', '-update', '1', 'palette.png'],
      ['-hide_banner', '-loglevel', 'error', '-y', '-framerate', '4', '-start_number', '1', '-i', 'frame-%03d.png',
        '-i', 'palette.png', '-filter_complex', '[0:v][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle',
        '-loop', '0', '-final_delay', '125', '-f', 'gif', path.join(t.store.dir, '.proof-20261204-090507.gif.partial')],
    ])
    assert.equal(ff[1].cwd, sdir)
    assert.equal(ff[2].cwd, sdir)
    const expected: Proof = {
      id: 'proof-20261204-090507',
      path: path.join(t.store.dir, 'proof-20261204-090507.gif'),
      embedPath: '.orca/gif-proofs/proof-20261204-090507.gif',
      createdAt: T0,
      worktree: t.root,
      worktreeName: path.basename(t.root),
      branch: 'main',
      frameCount: 3,
      fps: 4,
      width: 1280,
      height: 720, // the fake ffmpeg copies frames; the real bar height is covered by the integration test
      bytes: (await stat(path.join(t.store.dir, 'proof-20261204-090507.gif'))).size,
      labels: ['One', 'Three'],
      sessionId: s.id,
    }
    assert.deepEqual(proof, expected)
    assert.equal(proofMarkdown(proof), '![GIF proof: One](.orca/gif-proofs/proof-20261204-090507.gif)')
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

test('finish: frames of other sizes are normalised to the first frame', async () => {
  const t = await setup()
  try {
    await t.store.start()
    await t.store.snap({ file: await t.png('a.png', 800, 600), caption: false })
    await t.store.snap({ file: await t.png('b.png', 400, 900), caption: false })
    await t.store.snap({ file: await t.png('c.png', 800, 600), caption: false })
    const before = t.calls.length
    const proof = await t.store.finish()
    const norm = t.calls.slice(before).filter((c) => c.args.includes('-vf') && c.args.some((a) => a.startsWith('scale=')))
    assert.equal(norm.length, 1)
    assert.deepEqual(norm[0].args, normalizeArgs({ input: 'frame-002.png', output: 'norm-frame-002.png', width: 800, height: 600 }))
    assert.match(norm[0].args[norm[0].args.indexOf('-vf') + 1], /^scale=800:600:force_original_aspect_ratio=decrease:flags=lanczos,pad=800:600:/)
    assert.equal(proof.width, 800)
    assert.equal(proof.height, 600)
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
    assert.equal(p1.embedPath, '.orca/gif-proofs/login-flow.gif')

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
    assert.deepEqual(await ok.store.preflight(), { ffmpeg: { ok: true, version: '7.1-test', drawtext: true, hint: null }, orca: { ok: true } })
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

test('install hints per platform', () => {
  assert.match(installHint('linux'), /sudo dnf install ffmpeg.*sudo apt install ffmpeg/)
  assert.match(installHint('darwin'), /brew install ffmpeg/)
  assert.match(installHint('win32'), /winget install ffmpeg/)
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
    const warnings: string[] = []
    for (const [i, f] of files.entries()) warnings.push(...(await store.snap({ file: f, label: `Step ${i + 1}` })).warnings)
    const proof = await store.finish({ fps: 2 })
    const drawtext = (await store.preflight()).ffmpeg.drawtext
    const bar = drawtext ? 24 : 0
    assert.equal(warnings.length, drawtext ? 0 : 3)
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
