import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { main, type CliIo } from './cli.ts'
import { fakeRun, pngBytes, tempRoot, type FakeOptions } from './core/test-helpers.ts'
import type { ScreencastFns } from './core/types.ts'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()

async function cli(fake: FakeOptions = {}, screencast: Partial<ScreencastFns> = {}) {
  const { root, cleanup } = await tempRoot()
  const f = fakeRun(fake)
  const sc: Partial<ScreencastFns> = { detect: async () => ({ ok: false, reason: 'No screen recorder here.' }), ...screencast }
  const io = (): Partial<CliIo> & { out: string[]; err: string[] } => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: root, env: { ORCA_CLI_COMMAND: 'orca' }, run: f.run, now: () => T0, storeOptions: { spawnRecorder: () => 4242, isAlive: () => true, stopProcess: async () => {}, screencast: sc } }
  }
  const call = async (...argv: string[]) => {
    const i = io()
    const code = await main(argv, i)
    return { code, out: i.out.join(''), err: i.err.join('') }
  }
  const json = async (...argv: string[]) => {
    const r = await call(...argv, '--json')
    assert.equal(r.err, '')
    return { code: r.code, body: JSON.parse(r.out) }
  }
  return { root, cleanup, call, json, ...f }
}

test('usage errors exit 2', async () => {
  const t = await cli()
  try {
    assert.equal((await t.call()).code, 2)
    const unknown = await t.call('frobnicate')
    assert.equal(unknown.code, 2)
    assert.match(unknown.err, /Unknown command: frobnicate/)
    assert.equal((await t.call('start', '--bogus')).code, 2)
    assert.equal((await t.call('snap', '--label')).code, 2)
    assert.equal((await t.call('snap', '--source', 'camera')).code, 2)
    assert.equal((await t.call('finish', '--fps', 'fast')).code, 2)
    assert.equal((await t.call('remove')).code, 2)
    assert.equal((await t.call('list', 'extra')).code, 2)
    const bad = await t.json('finish', '--fps', 'x')
    assert.equal(bad.code, 2)
    assert.equal(bad.body.ok, false)
    assert.equal(bad.body.error.code, 'usage')
  } finally {
    await t.cleanup()
  }
})

test('--help and --version', async () => {
  const t = await cli()
  try {
    const h = await t.call('--help')
    assert.equal(h.code, 0)
    assert.match(h.out, /gif-proof start/)
    assert.match(h.out, /install-skill/)
    const v = await t.call('--version')
    assert.equal(v.code, 0)
    assert.match(v.out.trim(), /^\d+\.\d+\.\d+/)
  } finally {
    await t.cleanup()
  }
})

test('annotation policy is validated before a recorder starts or an existing session is replaced', async () => {
  const t = await cli()
  try {
    const mask = JSON.stringify({ kind: 'redact', box: { x: 1, y: 1, width: 20, height: 20 } })
    const { body } = await t.json('start', '--steps', '--annotations', mask)
    assert.equal(body.result.recorder.source, 'browser')
    for (const opts of [
      ['--annotations', mask, '--video'],
      ['--annotations', '{'],
      ['--annotations', mask, '--annotations', mask],
      ['--annotations', '{"kind":"redact","selector":"input"}', '--source', 'window'],
    ]) assert.equal((await t.call('start', '--steps', '--force', ...opts)).code, 2)
    assert.equal((await t.json('status')).body.result.id, body.result.id)
    assert.equal((await t.call('snap', '--annotations', mask)).code, 2)
    assert.equal((await t.call('snap', '--source', 'window')).code, 2)
    assert.equal((await t.call('snap')).code, 1)
    assert.ok(!t.of('orca').some(c => c.args.includes('--window')), 'an annotated capture cannot fall back to the window')
    assert.equal((await t.json('status')).body.result.frames.length, 0)
  } finally {
    await t.cleanup()
  }
})

test('start, snap, status, finish, list, remove with --json shapes', async () => {
  const t = await cli()
  try {
    const s = await t.json('start', '--steps')
    assert.equal(s.code, 0)
    assert.equal(s.body.ok, true)
    assert.equal(s.body.result.worktree, t.root)

    const again = await t.json('start', '--steps')
    assert.equal(again.code, 1)
    assert.deepEqual(Object.keys(again.body.error).sort(), ['code', 'hint', 'message'])
    assert.equal(again.body.error.code, 'session_active')

    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    const snap = await t.json('snap', '--file', 'a.png', '--label', 'Opened it')
    assert.equal(snap.code, 0)
    assert.equal(snap.body.result.frame.file, 'frame-001.png')
    assert.equal(snap.body.result.frame.label, 'Opened it')
    assert.deepEqual(snap.body.result.warnings, [])

    const st = await t.json('status')
    assert.equal(st.body.result.frames.length, 1)

    const fin = await t.json('finish', '--out', 'docs/x.gif')
    assert.equal(fin.code, 0)
    assert.equal(fin.body.result.id, 'x')
    assert.equal(fin.body.result.embedPath, 'docs/x.gif')
    assert.equal(fin.body.result.markdown, '![GIF proof: Opened it](docs/x.gif)')
    assert.ok(existsSync(path.join(t.root, 'docs/x.gif')))

    const list = await t.json('list')
    assert.deepEqual(list.body.result.map((p: { id: string }) => p.id), ['x'])
    assert.deepEqual((await t.json('status')).body, { ok: true, result: null })

    assert.deepEqual((await t.json('remove', 'x')).body, { ok: true, result: { removed: 'x' } })
    const gone = await t.json('remove', 'x')
    assert.equal(gone.code, 1)
    assert.equal(gone.body.error.code, 'not_found')
  } finally {
    await t.cleanup()
  }
})

test('human output says what to do next', async () => {
  const t = await cli()
  try {
    const started = await t.call('start', '--steps')
    assert.match(started.out, /capturing every 0\.25 s/)
    assert.match(started.out, /Just do your work/)
    assert.match(started.out, /snap --label/)
    assert.match(started.out, /gif-proof finish/)
    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    assert.match((await t.call('snap', '--file', 'a.png', '--label', 'Step')).out, /Frame 1 captured from file: Step/)
    const fin = await t.call('finish')
    assert.equal(fin.code, 0)
    assert.match(fin.out, /GIF proof: .*proof-20261204-090507\.gif/)
    assert.match(fin.out, /!\[GIF proof: Step\]\(\.gif-proofs\/proof-20261204-090507\.gif\)/)
    const noSession = await t.call('snap', '--file', 'a.png')
    assert.equal(noSession.code, 1)
    assert.match(noSession.err, /No session is recording\nStart one/)
    assert.match((await t.call('cancel')).out, /No session was recording/)
  } finally {
    await t.cleanup()
  }
})

test('finish warnings go to stderr in human mode', async () => {
  const t = await cli({ noDrawtext: true })
  try {
    await t.call('start', '--steps')
    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    assert.equal((await t.call('snap', '--file', 'a.png')).err, '')
    const r = await t.call('finish')
    assert.equal(r.code, 0)
    assert.match(r.err, /^warning: .*drawtext/)
    assert.match(r.out, /1 frames?, 2\.0 s \(real timing\)/)
  } finally {
    await t.cleanup()
  }
})

test('doctor: exit 3 with the install hint when ffmpeg is missing', async () => {
  const t = await cli({ noFfmpeg: true })
  try {
    const human = await t.call('doctor')
    assert.equal(human.code, 3)
    assert.match(human.err, /install ffmpeg/)
    const j = await t.json('doctor')
    assert.equal(j.code, 3)
    assert.equal(j.body.ok, false)
    assert.equal(j.body.error.code, 'ffmpeg_missing')
    assert.match(j.body.error.hint, /install ffmpeg/)
  } finally {
    await t.cleanup()
  }
})

test('finish exits 3 when ffmpeg is missing', async () => {
  const t = await cli({ noFfmpeg: true })
  try {
    await t.call('start', '--steps')
    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    await t.call('snap', '--file', 'a.png')
    const r = await t.json('finish')
    assert.equal(r.code, 3)
    assert.equal(r.body.error.code, 'ffmpeg_missing')
  } finally {
    await t.cleanup()
  }
})

test('doctor ok', async () => {
  const t = await cli()
  try {
    const j = await t.json('doctor')
    assert.equal(j.code, 0)
    assert.deepEqual(j.body.result.ffmpeg, { ok: true, version: '7.1-test', drawtext: true, hint: null })
  } finally {
    await t.cleanup()
  }
})

test('standalone doctor omits unavailable optional integrations and preserves JSON fields', async () => {
  const t = await cli({ orcaStatus: false })
  try {
    const human = await t.call('doctor')
    assert.equal(human.code, 0)
    assert.equal(human.err, '')
    assert.doesNotMatch(human.out, /(?:^|\n)(?:orca|video):|GNOME|stills/i)
    assert.match(human.out, /ffmpeg:/)
    assert.match(human.out, /smooth \(default\):/)
    const json = await t.json('doctor')
    assert.equal(json.body.result.orca.ok, false)
    assert.equal(json.body.result.screencast.ok, false)
  } finally {
    await t.cleanup()
  }
  const missing = await cli({ noFfmpeg: true, orcaStatus: false })
  try {
    const human = await missing.call('doctor')
    assert.equal(human.code, 3)
    assert.doesNotMatch(human.out + human.err, /(?:^|\n)(?:orca|video):|GNOME/i)
  } finally {
    await missing.cleanup()
  }
})

test('--worktree resolves through orca worktree show', async () => {
  const t = await cli()
  try {
    const other = await tempRoot()
    const t2 = await cli({ worktreeShow: other.root })
    try {
      const s = await t2.json('start', '--steps', '--worktree', 'branch:feature')
      assert.equal(s.body.result.worktree, other.root)
      assert.deepEqual(t2.of('orca')[0].args, ['worktree', 'show', '--worktree', 'branch:feature', '--json'])
      const bad = await t.json('status', '--worktree', 'branch:nope')
      assert.equal(bad.code, 1)
      assert.equal(bad.body.error.code, 'not_found')
    } finally {
      await t2.cleanup()
      await other.cleanup()
    }
  } finally {
    await t.cleanup()
  }
})

test('install-skill: bad scope is a usage error', async () => {
  const t = await cli()
  try {
    assert.equal((await t.call('install-skill', '--scope', 'galaxy')).code, 2)
  } finally {
    await t.cleanup()
  }
})

test('start: automatic by default, --manual, recorder options, status, record', async () => {
  const t = await cli({ browserImage: () => pngBytes(64, 48), page: () => null })
  try {
    const auto = await t.json('start', '--interval', '0.5', '--source', 'browser', '--max-frames', '7', '--max-seconds', '30')
    assert.equal(auto.code, 0)
    assert.deepEqual({ ...auto.body.result.recorder, startedAt: 0 }, { pid: 4242, startedAt: 0, intervalMs: 500, source: 'browser', maxFrames: 7, maxSeconds: 30 })
    const st = await t.call('status')
    assert.match(st.out, /0 frames\. Recorder running \(pid 4242, every 0\.5 s, browser\)\./)

    for (const bad of [['--interval', '0.05'], ['--interval', 'x'], ['--max-frames', '0'], ['--max-frames', '1.5'], ['--max-seconds', '-1'], ['--source', 'camera'], ['--manual', '--interval', '2']]) {
      assert.equal((await t.call('start', '--steps', '--force', ...bad)).code, 2, bad.join(' '))
    }
    // --url opens a page in the smooth recorder, which stills mode does not run.
    assert.equal((await t.call('start', '--steps', '--force', '--url', 'http://localhost:3000')).code, 2)
    assert.equal((await t.call('start', '--force', '--manual', '--url', 'http://localhost:3000')).code, 2)

    const manual = await t.call('start', '--force', '--manual')
    assert.equal(manual.code, 0)
    assert.match(manual.out, /snap/)
    assert.match((await t.call('status')).out, /No recorder: frames only on snap\./)

    // The hidden record command runs the loop with injected timing until a limit.
    const id = (await t.json('start', '--steps', '--force', '--max-seconds', '3')).body.result.id
    const out: string[] = []
    let clock = T0
    const r = await main(['record', '--session', id], {
      stdout: (s) => out.push(s), stderr: () => {}, cwd: t.root, env: { ORCA_CLI_COMMAND: 'orca' }, run: t.run, now: () => T0,
      storeOptions: { spawnRecorder: () => 4242, isAlive: () => true, stopProcess: async () => {} },
      recordOptions: { now: () => clock, sleep: async (ms) => { clock += ms }, signal: new AbortController().signal, overlap: 1, pointer: null },
    })
    assert.equal(r, 0)
    assert.match(out.join(''), /Recorder stopped \(max_seconds\) after 12 ticks, 1 frames kept\./)
    assert.match((await t.call('status')).out, /Recorder stopped: It reached its time limit of 3 seconds\./)
    assert.equal((await t.call('record', '--session', 'nope')).code, 1)
  } finally {
    await t.cleanup()
  }
})

test('finish flags: --max-hold, --max-width, --no-cursor; --fps excludes the real-timing flags', async () => {
  const t = await cli()
  try {
    await writeFile(path.join(t.root, 'a.png'), pngBytes(1280, 720))
    for (const bad of [['--fps', '4', '--max-hold', '2'], ['--fps', '4', '--no-cursor'], ['--max-hold', 'x'], ['--max-width', '10'], ['--fps', '99']]) {
      await t.call('start', '--force', '--manual')
      await t.call('snap', '--file', 'a.png')
      assert.equal((await t.call('finish', ...bad)).code, 2, bad.join(' '))
    }
    await t.call('start', '--force', '--manual')
    await t.call('snap', '--file', 'a.png')
    const before = t.calls.length
    const r = await t.json('finish', '--max-hold', '3', '--max-width', '640', '--no-cursor')
    assert.equal(r.code, 0)
    assert.equal(r.body.result.fps, 0)
    assert.equal(r.body.result.durationMs, 2000)
    assert.ok(t.calls.slice(before).some((c) => c.args.some((a) => a.startsWith('scale=640:360:'))))
    await t.call('start', '--force', '--manual')
    await t.call('snap', '--file', 'a.png')
    assert.match((await t.call('finish', '--fps', '2')).out, /\n1 frame, 1\.5 s \(2 fps\)/)
  } finally {
    await t.cleanup()
  }
})

test('start --video: falls back with one sentence and exit 0; status and doctor say why; --manual refuses it', async () => {
  const t = await cli({ browser: { error: 'browser_no_tab' } })
  try {
    const r = await t.call('start', '--video')
    assert.equal(r.code, 0)
    assert.match(r.out, /\nVideo: not recording, stills only\. No screen recorder here\.\n/)
    const st = await t.call('status')
    assert.match(st.out, / No video: No screen recorder here\./)
    const d = await t.call('doctor')
    assert.match(d.out, /video \(start --steps --video\): no, stills only\. No screen recorder here\./)
    assert.deepEqual((await t.json('doctor')).body.result.screencast, { ok: false, backend: null, reason: 'No screen recorder here.' })
    const m = await t.call('start', '--manual', '--video', '--force')
    assert.equal(m.code, 2)
    assert.match(m.err, /--manual takes no recorder options \(--video/)
  } finally {
    await t.cleanup()
  }
  const v = await cli({}, {
    detect: async () => ({ ok: true, backend: 'gnome-window', fallback: null, reason: 'Mutter can record the focused window.', gjs: 'gjs', helper: 'h' }),
    start: async (o) => ({ backend: o.backend, pid: 99, file: `${o.file}.mkv`, startedAt: T0, log: `${o.file}.log` }),
  })
  try {
    const r = await v.call('start', '--video')
    assert.equal(r.code, 0)
    assert.match(r.out, /\nVideo: recording the screen at 30 frames a second \(gnome-window\); keep the tab visible until finish\.\n/)
    assert.match((await v.call('status')).out, / Video recording \(gnome-window, pid 99\)\./)
    const f = await v.call('finish', '--fps', '2')
    assert.equal(f.code, 2, '--fps with a video session is a usage error')
    assert.match(f.err, /fps does not apply\nFinish without --fps\./)
    assert.match((await v.call('--help')).out, /--video enables desktop video on GNOME Wayland and falls back to stills/)
  } finally {
    await v.cleanup()
  }
})

test('profile options: --profile is for the smooth browser, --orca-profile opens its own Orca tab, and a Default-profile tab is refused', async () => {
  const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result }), stderr: '' })
  const t = await cli({
    override: (c) => {
      if (c.cmd !== 'orca' || c.args[0] !== 'tab') return undefined
      if (c.args[1] === 'list') return ok({ tabs: [{ browserPageId: 'mine', profileId: 'default', active: true }] })
      if (c.args[1] === 'profile' && c.args[2] === 'create') return ok({ profile: { id: 'fresh', scope: 'isolated' } })
      if (c.args[1] === 'create') return ok({ browserPageId: 'own' })
      return ok({})
    },
  })
  try {
    assert.equal((await t.call('start', '--steps', '--profile', 'buyer')).code, 2)
    assert.equal((await t.call('start', '--orca-profile', '')).code, 2)
    const refused = await t.call('start', '--manual')
    assert.equal(refused.code, 2)
    assert.match(refused.err, /"Default" browser profile/)
    assert.match(refused.err, /--orca-profile new/)
    const own = await t.json('start', '--manual', '--orca-profile', 'new', '--url', 'https://example.test/')
    assert.equal(own.code, 0)
    assert.deepEqual(own.body.result.orcaTab, { pageId: 'own', profileId: 'fresh', ownsProfile: true })
    assert.equal((await t.call('start', '--manual', '--force', '--allow-default-profile')).code, 0)
  } finally {
    await t.cleanup()
  }
})
