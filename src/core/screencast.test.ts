import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Run, RunResult } from './types.ts'
import {
  type Gray,
  ScreencastError,
  captionSegments,
  detectScreencast,
  gifArgs,
  helperArgs,
  helperEnv,
  locate,
  matchStill,
  mp4Args,
  mp4Filter,
  renderScreencast,
  renderSize,
  resample,
  scorePlacement,
  sessionPaths,
  startScreencast,
  stopScreencast,
  verifyAt,
} from './screencast.ts'

// ------------------------------------------------------------------ synthetic pictures

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

function blank(width: number, height: number, v = 40): Gray {
  return { width, height, data: new Uint8Array(width * height).fill(v) }
}

function fillRect(g: Gray, x: number, y: number, w: number, h: number, v: number): void {
  for (let j = Math.max(0, y); j < Math.min(g.height, y + h); j++) g.data.fill(v, j * g.width + Math.max(0, x), j * g.width + Math.min(g.width, x + w))
}

/** A busy "desktop": random rectangles of random grey. */
function scene(width: number, height: number, seed: number, rects = 120): Gray {
  const r = rng(seed)
  const g = blank(width, height, 30 + Math.floor(r() * 40))
  for (let i = 0; i < rects; i++) fillRect(g, Math.floor(r() * width), Math.floor(r() * height), 8 + Math.floor(r() * 80), 6 + Math.floor(r() * 50), Math.floor(r() * 256))
  return g
}

function crop(g: Gray, x: number, y: number, w: number, h: number): Gray {
  const out = new Uint8Array(w * h)
  for (let j = 0; j < h; j++) out.set(g.data.subarray((y + j) * g.width + x, (y + j) * g.width + x + w), j * w)
  return { width: w, height: h, data: out }
}

function paste(dst: Gray, src: Gray, x: number, y: number): void {
  for (let j = 0; j < src.height; j++) dst.data.set(src.data.subarray(j * src.width, (j + 1) * src.width), (y + j) * dst.width + x)
}

// ------------------------------------------------------------------ matching maths

test('resample averages 2x2 blocks and keeps size when unchanged', () => {
  const g: Gray = { width: 4, height: 2, data: Uint8Array.from([0, 100, 200, 200, 100, 200, 0, 0]) }
  assert.deepEqual([...resample(g, 2, 1).data], [100, 100])
  assert.equal(resample(g, 4, 2), g)
})

test('matchStill finds an exact crop of the frame', () => {
  const frame = scene(480, 300, 1)
  const still = crop(frame, 131, 77, 160, 110)
  const m = matchStill(frame, still, { scales: [1] })
  assert.equal(m.ok, true, JSON.stringify(m))
  if (!m.ok) return
  assert.ok(Math.abs(m.x - 131) <= 1 && Math.abs(m.y - 77) <= 1, `${m.x},${m.y}`)
  assert.deepEqual([m.width, m.height, m.scale], [160, 110, 1])
  assert.ok(m.score > 0.95)
})

test('matchStill finds a still shown at 1.25x, with and without the scale hint', () => {
  const page = scene(200, 128, 7, 60)
  const frame = scene(640, 400, 2)
  paste(frame, resample(page, 250, 160), 300, 120)
  for (const scales of [[1.25], undefined]) {
    const m = matchStill(frame, page, { scales })
    assert.equal(m.ok, true, JSON.stringify(m))
    if (!m.ok) continue
    assert.equal(m.scale, 1.25)
    assert.ok(Math.abs(m.x - 300) <= 2 && Math.abs(m.y - 120) <= 2, `${m.x},${m.y}`)
    assert.deepEqual([m.width, m.height], [250, 160])
  }
})

test('matchStill misses a still that is not on screen', () => {
  const frame = scene(480, 300, 3)
  const m = matchStill(frame, crop(scene(480, 300, 4), 100, 80, 160, 110))
  assert.equal(m.ok, false)
  assert.match(m.ok ? '' : m.reason, /not found/)
})

test('matchStill misses a dark page over a dark window with different text', () => {
  // Both mostly the same dark grey: the plain share is high, the structure does not line up.
  const page = blank(200, 120, 36)
  for (let i = 0; i < 6; i++) fillRect(page, 20, 15 + i * 16, 60 + i * 15, 4, 230)
  const frame = blank(500, 320, 38)
  for (let i = 0; i < 12; i++) fillRect(frame, 260 + (i % 3) * 30, 20 + i * 22, 40, 3, 220)
  const m = matchStill(frame, page)
  assert.equal(m.ok, false, JSON.stringify(m))
})

test('matchStill refuses a still that matches two places', () => {
  const tile = scene(120, 80, 9, 30)
  const frame = scene(520, 300, 5)
  paste(frame, tile, 40, 50)
  paste(frame, tile, 330, 180)
  const m = matchStill(frame, tile, { scales: [1] })
  assert.equal(m.ok, false)
  assert.match(m.ok ? '' : m.reason, /more than one place/)
})

test('matchStill refuses a plain still', () => {
  const m = matchStill(scene(300, 200, 1), blank(100, 60, 200))
  assert.equal(m.ok, false)
  assert.match(m.ok ? '' : m.reason, /too plain/)
})

test('scorePlacement: identical is 1, outside the frame is 0', () => {
  const f = scene(100, 80, 11, 20)
  assert.equal(scorePlacement(f, crop(f, 10, 10, 50, 40), 10, 10).score, 1)
  assert.equal(scorePlacement(f, crop(f, 10, 10, 50, 40), 60, 10).score, 0)
})

test('verifyAt confirms the same rectangle and rejects a moved tab', () => {
  const frame = scene(480, 300, 6)
  const rect = { x: 100, y: 60, width: 160, height: 100 }
  const still = crop(frame, rect.x, rect.y, rect.width, rect.height)
  assert.ok(verifyAt(frame, still, rect) > 0.95)
  const moved = scene(480, 300, 6)
  paste(moved, scene(480, 300, 99), 0, 0)
  paste(moved, still, 250, 150)
  assert.ok(verifyAt(moved, still, rect) < 0.5)
})

// ------------------------------------------------------------------ fakes

type Call = { cmd: string; args: string[]; cwd?: string }

function fake(handler: (c: Call) => Promise<RunResult | undefined> | RunResult | undefined): { run: Run; calls: Call[] } {
  const calls: Call[] = []
  const run: Run = async (cmd, args, opts) => {
    const c = { cmd, args: [...args], cwd: opts?.cwd }
    calls.push(c)
    return (await handler(c)) ?? { code: 127, stdout: '', stderr: `${cmd}: not faked` }
  }
  return { run, calls }
}

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const probeJson = (w: number, h: number, durationS = 8, frames = 240) =>
  ok(JSON.stringify({ streams: [{ width: w, height: h, avg_frame_rate: '30/1', nb_frames: String(frames) }], format: { duration: String(durationS) } }))

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'screencast-test-'))
}

// ------------------------------------------------------------------ detection

const gnomeEnv = { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' }
const checkLine = (window: object, screen: object) => ok(`(gjs:1): Gjs-WARNING noise\n${JSON.stringify({ event: 'check', window, screen })}\n`)

test('detectScreencast prefers the window recorder', async () => {
  const { run, calls } = fake(() => checkLine({ supported: true, encoder: 'openh264' }, { supported: true }))
  const r = await detectScreencast(run, { platform: 'linux', env: gnomeEnv, uid: 1000, helper: '/h.js' })
  assert.deepEqual(r, { ok: true, backend: 'gnome-window', fallback: 'gnome-screen', reason: 'Mutter can record the focused window (openh264).', gjs: 'gjs', helper: '/h.js' })
  assert.deepEqual(calls[0].args, ['-m', '/h.js', '--check', '--bus', 'unix:path=/run/user/1000/bus', '--runtime-dir', '/run/user/1000'])
})

test('detectScreencast falls back to the whole screen and says why', async () => {
  const { run } = fake(() => checkLine({ supported: false, reason: 'GStreamer has no pipewiresrc element' }, { supported: true }))
  const r = await detectScreencast(run, { platform: 'linux', env: gnomeEnv })
  assert.equal(r.ok && r.backend, 'gnome-screen')
  assert.match(r.reason, /pipewiresrc/)
})

test('detectScreencast says why nothing is available', async () => {
  const none = fake(() => undefined).run
  const cases: [string, Record<string, string>, RegExp][] = [
    ['darwin', gnomeEnv, /this is macOS\.$/],
    ['win32', gnomeEnv, /this is Windows\.$/],
    ['linux', { XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'GNOME' }, /X11 session/],
    ['linux', { XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }, /desktop is KDE/],
    ['linux', gnomeEnv, /gjs .* was not found/],
  ]
  for (const [platform, env, reason] of cases) {
    const r = await detectScreencast(none, { platform, env })
    assert.equal(r.ok, false)
    assert.match(r.reason, reason)
  }
  const neither = fake(() => checkLine({ supported: false, reason: 'no Mutter' }, { supported: false, reason: 'ScreencastSupported is false.' })).run
  const r = await detectScreencast(neither, { platform: 'linux', env: gnomeEnv })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'Neither GNOME recorder is available: no Mutter; ScreencastSupported is false.')
})

// ------------------------------------------------------------------ start and stop

function helperFake(o: { lines?: (args: string[]) => string[]; aliveFor?: number } = {}) {
  const logs = new Map<string, string>()
  let clock = 1000
  let alive = true
  const killed: string[] = []
  const removed: string[] = []
  const spawned: string[][] = []
  const envs: Record<string, string>[] = []
  const d = {
    spawn: (cmd: string, args: string[], log: string, env: Record<string, string>) => {
      spawned.push([cmd, ...args])
      envs.push(env)
      logs.set(log, (o.lines?.(args) ?? []).join('\n'))
      return 4242
    },
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms
    },
    isAlive: () => alive,
    kill: (_pid: number, sig: 'SIGTERM' | 'SIGKILL') => {
      killed.push(sig)
      if (sig === 'SIGKILL' || o.aliveFor === undefined) alive = false
    },
    readText: async (f: string) => logs.get(f) ?? '',
    fileSize: async () => 1234,
    remove: async (f: string) => {
      removed.push(f)
    },
  }
  return { d, logs, killed, removed, spawned, envs, setAlive: (v: boolean) => (alive = v) }
}

const started = (file: string, at = 5000) => JSON.stringify({ event: 'started', file, at })

test('startScreencast spawns the helper and resolves with the real file and start time', async () => {
  const f = helperFake({ lines: (a) => [started(`${a[a.indexOf('--file') + 1]}.mkv`)] })
  const h = await startScreencast({ backend: 'gnome-window', file: '/s/rec.mp4', fps: 30, maxSeconds: 60 }, { ...f.d, helper: '/h.js', env: {}, uid: 1000 })
  assert.deepEqual(h, { backend: 'gnome-window', pid: 4242, file: '/s/rec.mkv', startedAt: 5000, log: '/s/rec.log' })
  assert.deepEqual(f.spawned[0], [
    'gjs', '-m', '/h.js', '--backend', 'window', '--file', '/s/rec', '--fps', '30', '--max-seconds', '60', '--watch', '/s',
    '--bus', 'unix:path=/run/user/1000/bus', '--runtime-dir', '/run/user/1000',
  ])
  assert.deepEqual(helperArgs('/h.js', { backend: 'gnome-screen', file: '/a', fps: 30, maxSeconds: 5, watchDir: '/w' }), ['-m', '/h.js', '--backend', 'screen', '--file', '/a', '--fps', '30', '--max-seconds', '5', '--watch', '/w'])
})

test('startScreencast reports the helper error, an early exit and a timeout', async () => {
  const err = helperFake({ lines: () => ['{"event":"error","message":"GNOME refused"}'] })
  await assert.rejects(startScreencast({ backend: 'gnome-screen', file: '/s/r' }, err.d), (e: ScreencastError) => e.code === 'start_failed' && /GNOME refused/.test(e.message))
  const dead = helperFake()
  dead.setAlive(false)
  await assert.rejects(startScreencast({ backend: 'gnome-screen', file: '/s/r' }, dead.d), (e: ScreencastError) => e.code === 'start_failed')
  const slow = helperFake({ aliveFor: 1 })
  await assert.rejects(startScreencast({ backend: 'gnome-screen', file: '/s/r', timeoutMs: 500 }, slow.d), (e: ScreencastError) => e.code === 'start_timeout' && /500 ms/.test(e.message))
  assert.deepEqual(slow.killed, ['SIGTERM'])
  await assert.rejects(startScreencast({ backend: 'gnome-screen', file: 'relative' }, slow.d), (e: ScreencastError) => e.code === 'invalid')
})

test('startScreencast with confirm stops and deletes the recording when the tab is not found', async () => {
  const f = helperFake({ lines: () => [started('/s/r.mkv')] })
  const { run } = fake(() => undefined)
  let located = 0
  const confirm = { run, still: async () => ({ file: '/s/still.png', at: 6200 }), scale: 1.25 }
  await assert.rejects(
    startScreencast({ backend: 'gnome-window', file: '/s/r', confirm }, { ...f.d, locate: async (_r, o) => { located = o.atMs; return { ok: false, reason: 'the still was not found on screen', score: 0.1 } } }),
    (e: ScreencastError) => e.code === 'not_focused' && /^Orca was not the focused window/.test(e.message)
  )
  assert.equal(located, 1200)
  assert.deepEqual(f.killed, ['SIGTERM'])
  assert.deepEqual(f.removed, ['/s/r.mkv', '/s/r.log'])
})

test('startScreencast with confirm returns the hit', async () => {
  const f = helperFake({ lines: () => [started('/s/r.mkv')] })
  const hit = { ok: true as const, x: 1, y: 2, width: 3, height: 4, score: 0.97, scale: 1, atMs: 1100 }
  const h = await startScreencast({ backend: 'gnome-window', file: '/s/r', confirm: { run: fake(() => undefined).run, still: async () => ({ file: '/s/a.png', at: 6000 }) } }, { ...f.d, locate: async () => hit })
  assert.deepEqual(h.located, hit)
  assert.deepEqual(f.killed, [])
})

test('stopScreencast signals, waits, and reads the finalized file from the log', async () => {
  const f = helperFake()
  f.logs.set('/s/r.log', [started('/s/r.mkv'), '{"event":"stopped","reason":"signal","ok":true,"file":"/s/r.mkv","at":9,"cpuMs":2500}'].join('\n'))
  const r = await stopScreencast({ backend: 'gnome-window', pid: 4242, file: '/s/r.mkv', startedAt: 1, log: '/s/r.log' }, f.d)
  assert.deepEqual(r, { file: '/s/r.mkv', ok: true, reason: 'signal', bytes: 1234, cpuMs: 2500 })
  assert.deepEqual(f.killed, ['SIGTERM'])
})

test('stopScreencast after a limit does not signal; a hung helper is killed', async () => {
  const done = helperFake()
  done.setAlive(false)
  done.logs.set('/l', '{"event":"stopped","reason":"max_seconds","ok":true,"file":"/s/r.mp4","at":9}')
  const r = await stopScreencast({ backend: 'gnome-screen', pid: 1, file: '/s/r.mp4', startedAt: 1, log: '/l' }, done.d)
  assert.equal(r.reason, 'max_seconds')
  assert.deepEqual(done.killed, [])
  const hung = helperFake({ aliveFor: 1 })
  const k = await stopScreencast({ backend: 'gnome-window', pid: 1, file: '/s/r.mkv', startedAt: 1, log: '/none' }, { ...hung.d, timeoutMs: 200 })
  assert.deepEqual(hung.killed, ['SIGTERM', 'SIGKILL'])
  assert.deepEqual([k.ok, k.reason], [false, 'killed'])
})

// ------------------------------------------------------------------ locate with a faked ffmpeg

function locateFake(frames: (ms: number) => Gray | null, still: Gray, still2?: Gray) {
  return fake(async (c) => {
    const last = c.args[c.args.length - 1]
    if (c.cmd === 'ffprobe') {
      if (last.endsWith('.png')) {
        const s = last.endsWith('2.png') && still2 ? still2 : still
        return probeJson(s.width, s.height, 0, 1)
      }
      const f = frames(0)!
      return probeJson(f.width, f.height)
    }
    if (c.cmd === 'ffmpeg') {
      const input = c.args[c.args.indexOf('-i') + 1]
      let g: Gray | null
      if (input.endsWith('.png')) g = input.endsWith('2.png') && still2 ? still2 : still
      else g = frames(Math.round(Number(c.args[c.args.indexOf('-ss') + 1]) * 1000))
      if (!g) return { code: 1, stdout: '', stderr: 'no frame' }
      await writeFile(path.join(c.cwd!, last), g.data)
      return ok()
    }
    return undefined
  })
}

test('locate finds the tab, verifies it at a second moment and leaves no scratch frames', async () => {
  const dir = await tempDir()
  try {
    const frame = scene(640, 400, 21)
    const page = crop(frame, 200, 100, 200, 140)
    const { run } = locateFake(() => frame, page, page)
    const r = await locate(run, { video: path.join(dir, 'rec.mkv'), still: '/x/s1.png', atMs: 1000, scale: 1, verify: { still: '/x/s2.png', atMs: 4000 } })
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.ok) assert.deepEqual([r.x, r.y, r.width, r.height], [200, 100, 200, 140])
    assert.deepEqual(await readdir(dir), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('locate misses when the second moment does not match', async () => {
  const dir = await tempDir()
  try {
    const frame = scene(640, 400, 22)
    const later = scene(640, 400, 23)
    const page = crop(frame, 150, 90, 200, 140)
    const { run } = locateFake((ms) => (ms < 2000 ? frame : later), page, page)
    const r = await locate(run, { video: path.join(dir, 'rec.mkv'), still: '/x/s1.png', atMs: 500, scale: 1, verify: { still: '/x/s2.png', atMs: 5000 } })
    assert.equal(r.ok, false)
    assert.match(r.ok ? '' : r.reason, /second still/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ render

test('mp4Filter crops first, then rate, scale, caption bar, and yuv420p', () => {
  const f = mp4Filter({ crop: { x: 10, y: 20, width: 1000, height: 640 }, fps: 30, size: { width: 960, height: 614 }, segments: [{ start: 0, end: 2.5 }], clock: true })
  const parts = f.split(',').filter((p) => /^[a-z]+=/.test(p))
  assert.equal(parts[0], 'crop=1000:640:10:20')
  assert.match(f, /pad=iw:ih\+40:0:0:color=0x16181d/)
  assert.match(f, /drawtext=textfile=cap-0\.txt:.*enable='between\(t,0\.000,2\.499\)'/)
  assert.match(f, /drawtext=textfile=clock-0\.txt/)
  assert.ok(f.endsWith('format=yuv420p'))
  assert.ok(!mp4Filter({ crop: { x: 0, y: 0, width: 10, height: 10 }, fps: 30, size: { width: 10, height: 10 }, segments: [], clock: false }).includes('drawtext'))
})

test('renderSize caps the width and keeps both sides even', () => {
  assert.deepEqual(renderSize({ x: 0, y: 0, width: 1276, height: 827 }, 960), { width: 960, height: 622 })
  assert.deepEqual(renderSize({ x: 0, y: 0, width: 801, height: 451 }, 960), { width: 802, height: 452 })
})

test('captionSegments run each caption until the next, inside the cut', () => {
  assert.deepEqual(captionSegments([{ atMs: 4000, text: 'b' }, { atMs: 500, text: 'a' }, { atMs: 9000, text: 'late' }], 1000, 8000), [
    { start: 0, end: 3, text: 'a', atMs: 500 },
    { start: 3, end: 7, text: 'b', atMs: 4000 },
  ])
})

test('mp4Args and gifArgs', () => {
  assert.deepEqual(mp4Args({ video: '/v.mkv', fromMs: 500, toMs: 8500, filter: 'F', encoder: 'libx264', output: '/o.mp4' }), [
    '-hide_banner', '-loglevel', 'error', '-y', '-ss', '0.500', '-t', '8.000', '-i', '/v.mkv',
    '-vf', 'F', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', '/o.mp4',
  ])
  assert.match(gifArgs({ input: '/o.mp4', fps: 15, output: '/o.gif' }).join(' '), /fps=15,split\[a\]\[b\];\[a\]palettegen=stats_mode=full:max_colors=256\[p\];\[b\]\[p\]paletteuse=dither=sierra2_4a/)
})

test('renderScreencast rejects a crop outside the recording and writes nothing', async () => {
  const { run, calls } = fake((c) => (c.cmd === 'ffprobe' ? probeJson(1536, 960) : undefined))
  await assert.rejects(renderScreencast(run, { video: '/v.mkv', crop: { x: 600, y: 0, width: 1000, height: 500 }, out: '/o' }), (e: ScreencastError) => e.code === 'invalid')
  await assert.rejects(renderScreencast(run, { video: '/v.mkv', crop: { x: 0.5, y: 0, width: 100, height: 100 }, out: '/o' }), (e: ScreencastError) => e.code === 'invalid')
  assert.equal(calls.filter((c) => c.cmd === 'ffmpeg').length, 0)
})

test('renderScreencast writes the MP4 then the GIF from it, with captions from files', async () => {
  const dir = await tempDir()
  try {
    let captionText = ''
    const { run, calls } = fake(async (c) => {
      if (c.cmd === 'ffprobe') return probeJson(c.args.at(-1)!.endsWith('.gif') ? 960 : 1536, 960, 8, 240)
      if (c.cmd === 'ffmpeg' && c.args.includes('-encoders')) return ok(' V....D libx264              libx264 H.264\n')
      if (c.cmd === 'ffmpeg') {
        if (c.args.includes('-vf')) captionText = await import('node:fs/promises').then((fs) => fs.readFile(path.join(c.cwd!, 'cap-0.txt'), 'utf8'))
        await writeFile(c.args.at(-1)!, 'x')
        return ok()
      }
      return undefined
    })
    const r = await renderScreencast(run, { video: '/v.mkv', crop: { x: 100, y: 80, width: 1276, height: 827 }, fromMs: 500, toMs: 8000, captions: [{ atMs: 600, text: 'Box slides' }], clockStart: 0, out: path.join(dir, 'proof') })
    assert.equal(captionText, 'Box slides')
    const ff = calls.filter((c) => c.cmd === 'ffmpeg' && !c.args.includes('-encoders'))
    assert.equal(ff.length, 2)
    assert.equal(ff[0].args.at(-1), path.join(dir, 'proof.mp4'))
    assert.equal(ff[1].args[ff[1].args.indexOf('-i') + 1], path.join(dir, 'proof.mp4'))
    assert.equal(r.mp4.path, path.join(dir, 'proof.mp4'))
    assert.equal(r.gif.fps, 15)
    assert.deepEqual(await readdir(dir).then((f) => f.sort()), ['proof.gif', 'proof.mp4'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ stripped environments

test('sessionPaths: the environment wins, else systemd per-user defaults', () => {
  assert.deepEqual(sessionPaths({}, 1000), { runtimeDir: '/run/user/1000', bus: 'unix:path=/run/user/1000/bus' })
  assert.deepEqual(sessionPaths({ XDG_RUNTIME_DIR: '/rt' }, 1000), { runtimeDir: '/rt', bus: 'unix:path=/rt/bus' })
  assert.deepEqual(sessionPaths({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/b' }, null), { runtimeDir: null, bus: 'unix:path=/b' })
  assert.deepEqual(sessionPaths({}, null), { runtimeDir: null, bus: null })
})

test('detectScreencast asks the session bus when every variable is unset', async () => {
  const { run, calls } = fake(() => checkLine({ supported: true, encoder: 'openh264' }, { supported: true }))
  const r = await detectScreencast(run, { platform: 'linux', env: {}, uid: 1000, helper: '/h.js' })
  assert.equal(r.ok && r.backend, 'gnome-window')
  assert.deepEqual(calls[0].args, ['-m', '/h.js', '--check', '--bus', 'unix:path=/run/user/1000/bus', '--runtime-dir', '/run/user/1000'])
  const silent = fake(() => checkLine({ supported: false, reason: "Mutter's ScreenCast service did not answer: no bus" }, { supported: false, reason: "GNOME Shell's Screencast service did not answer: no bus" })).run
  const miss = await detectScreencast(silent, { platform: 'linux', env: {}, uid: 1000 })
  assert.equal(miss.ok, false)
  assert.match(miss.reason, /did not answer/)
})

test('the helper gets the bus and runtime folder the parent lacks, and keeps the rest', async () => {
  assert.deepEqual(helperEnv({ HOME: '/home/u', PATH: '/usr/bin', EMPTY: undefined }, 1000), {
    HOME: '/home/u', PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  })
  const kept = helperEnv({ XDG_RUNTIME_DIR: '/rt', DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/x' }, 1000)
  assert.deepEqual([kept.XDG_RUNTIME_DIR, kept.DBUS_SESSION_BUS_ADDRESS], ['/rt', 'unix:abstract=/x'])
  const f = helperFake({ lines: () => [started('/s/r.mkv')] })
  await startScreencast({ backend: 'gnome-window', file: '/s/r' }, { ...f.d, env: { HOME: '/home/u' }, uid: 1000 })
  assert.deepEqual(f.envs[0], { HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' })
})

test('startScreencast turns the lock refusal into a plain locked error', async () => {
  const msg = 'GNOME is not allowing screen recording right now, most likely because the screen is locked.'
  const f = helperFake({ lines: () => [JSON.stringify({ event: 'error', code: 'locked', message: msg })] })
  await assert.rejects(startScreencast({ backend: 'gnome-window', file: '/s/r' }, { ...f.d, env: {}, uid: 1000 }), (e: ScreencastError) => e.code === 'locked' && e.message === msg)
})
