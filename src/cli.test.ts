import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { main, type CliIo } from './cli.ts'
import { fakeRun, pngBytes, tempRoot, type FakeOptions } from './core/test-helpers.ts'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()

async function cli(fake: FakeOptions = {}) {
  const { root, cleanup } = await tempRoot()
  const f = fakeRun(fake)
  const io = (): Partial<CliIo> & { out: string[]; err: string[] } => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: root, env: {}, run: f.run, now: () => T0 }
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
    assert.match(h.out, /orca-gif-proof start/)
    assert.match(h.out, /install-skill/)
    const v = await t.call('--version')
    assert.equal(v.code, 0)
    assert.match(v.out.trim(), /^\d+\.\d+\.\d+/)
  } finally {
    await t.cleanup()
  }
})

test('start, snap, status, finish, list, remove with --json shapes', async () => {
  const t = await cli()
  try {
    const s = await t.json('start')
    assert.equal(s.code, 0)
    assert.equal(s.body.ok, true)
    assert.equal(s.body.result.worktree, t.root)

    const again = await t.json('start')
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
    assert.match((await t.call('start')).out, /Next: orca-gif-proof snap --label/)
    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    assert.match((await t.call('snap', '--file', 'a.png', '--label', 'Step')).out, /Frame 1 captured from file: Step/)
    const fin = await t.call('finish')
    assert.equal(fin.code, 0)
    assert.match(fin.out, /GIF proof: .*proof-20261204-090507\.gif/)
    assert.match(fin.out, /!\[GIF proof: Step\]\(\.orca\/gif-proofs\/proof-20261204-090507\.gif\)/)
    const noSession = await t.call('snap', '--file', 'a.png')
    assert.equal(noSession.code, 1)
    assert.match(noSession.err, /No session is recording\nStart one/)
    assert.match((await t.call('cancel')).out, /No session was recording/)
  } finally {
    await t.cleanup()
  }
})

test('snap warnings go to stderr in human mode', async () => {
  const t = await cli({ noDrawtext: true })
  try {
    await t.call('start')
    await writeFile(path.join(t.root, 'a.png'), pngBytes(640, 480))
    const r = await t.call('snap', '--file', 'a.png')
    assert.equal(r.code, 0)
    assert.match(r.err, /^warning: .*drawtext/)
  } finally {
    await t.cleanup()
  }
})

test('doctor: exit 3 with the install hint when ffmpeg is missing', async () => {
  const t = await cli({ noFfmpeg: true })
  try {
    const human = await t.call('doctor')
    assert.equal(human.code, 3)
    assert.match(human.err, /Install ffmpeg/)
    const j = await t.json('doctor')
    assert.equal(j.code, 3)
    assert.equal(j.body.ok, false)
    assert.equal(j.body.error.code, 'ffmpeg_missing')
    assert.match(j.body.error.hint, /Install ffmpeg/)
  } finally {
    await t.cleanup()
  }
})

test('finish exits 3 when ffmpeg is missing', async () => {
  const t = await cli({ noFfmpeg: true })
  try {
    await t.call('start')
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

test('--worktree resolves through orca worktree show', async () => {
  const t = await cli()
  try {
    const other = await tempRoot()
    const t2 = await cli({ worktreeShow: other.root })
    try {
      const s = await t2.json('start', '--worktree', 'branch:feature')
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
