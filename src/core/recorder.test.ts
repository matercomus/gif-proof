import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProofStore, defaultIsAlive, defaultStopProcess, ProofError } from './proof-store.ts'
import { recordLoop, type RecordSettings } from './recorder.ts'
import { CELL_DELTA, MIN_CELLS, changedCells, signatureArgs, visiblyChanged } from './ffmpeg.ts'
import type { AutoSnapResult, Session } from './types.ts'
import { fakeRun, shot, tempRoot, type FakeOptions } from './test-helpers.ts'
import { spawn } from 'node:child_process'

const T0 = new Date(2026, 11, 4, 9, 5, 7).getTime()

/** A store with a fake recorder process: `alive` says which pids live, `log` what happened. */
async function setup(fake: FakeOptions = {}) {
  const { root, cleanup } = await tempRoot()
  const f = fakeRun(fake)
  const alive = new Set<number>()
  const log: string[] = []
  let nextPid = 5000
  const store = createProofStore({
    root,
    run: f.run,
    now: () => T0,
    ffmpegBin: 'ffmpeg',
    orcaBin: 'orca',
    gitBin: 'git',
    spawnRecorder: (s, settings) => {
      const pid = nextPid++
      alive.add(pid)
      log.push(`spawn ${pid} ${s.id} ${JSON.stringify(settings)}`)
      return pid
    },
    isAlive: (pid) => alive.has(pid),
    stopProcess: async (pid) => {
      // What the recorder would see: is its session's folder still there when it is stopped?
      const id = JSON.parse(await readFile(path.join(root, '.orca/gif-proofs/active.json'), 'utf8').catch(() => '{}')).sessionId
      log.push(`stop ${pid} session-folder=${id ? existsSync(path.join(root, '.orca/gif-proofs', id)) : 'none'}`)
      alive.delete(pid)
    },
  })
  return { root, store, cleanup, alive, log, ...f }
}

const settings: RecordSettings = { intervalMs: 1000, source: 'auto', maxFrames: 120, maxSeconds: 600 }

test('change detection: a few cells is noise, MIN_CELLS cells is a change', () => {
  const a = new Uint8Array(96 * 54)
  const b = a.slice()
  for (let i = 0; i < MIN_CELLS - 1; i++) b[i] = 255
  b[100] = CELL_DELTA // not more than CELL_DELTA: unchanged
  assert.equal(changedCells(a, b), MIN_CELLS - 1)
  assert.equal(visiblyChanged(a, b), false)
  b[200] = 255
  assert.equal(visiblyChanged(a, b), true)
  assert.equal(visiblyChanged(null, b), true)
  assert.deepEqual(signatureArgs('in.png', 'in.sig'), [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', 'in.png',
    '-vf', 'scale=96:54:flags=area,format=gray', '-frames:v', '1', '-f', 'rawvideo', 'in.sig',
  ])
})

test('start auto spawns the recorder and stores its pid; a dead pid reads as recorder null', async () => {
  const t = await setup()
  try {
    const s = await t.store.start({ auto: true, intervalMs: 500, source: 'browser', maxFrames: 10, maxSeconds: 60 })
    assert.deepEqual(s.recorder, { pid: 5000, startedAt: T0, intervalMs: 500, source: 'browser', maxFrames: 10, maxSeconds: 60 })
    assert.match(t.log[0], /^spawn 5000 .* \{"intervalMs":500,"source":"browser","maxFrames":10,"maxSeconds":60\}$/)
    const stored = JSON.parse(await readFile(path.join(t.store.dir, s.id, 'session.json'), 'utf8')) as Session
    assert.equal(stored.recorder?.pid, 5000)
    assert.equal((await t.store.active())?.recorder?.pid, 5000)
    t.alive.delete(5000)
    assert.equal((await t.store.active())?.recorder, null)
    // Defaults, and validation.
    const d = await t.store.start({ auto: true, force: true })
    assert.deepEqual({ ...d.recorder, pid: 0 }, { pid: 0, startedAt: T0, intervalMs: 1000, source: 'auto', maxFrames: 120, maxSeconds: 600 })
    await assert.rejects(t.store.start({ auto: true, force: true, intervalMs: 100 }), (e: ProofError) => e.code === 'invalid')
    assert.equal((await t.store.start({ force: true })).recorder, null, 'manual start spawns nothing')
  } finally {
    await t.cleanup()
  }
})

test('autoSnap keeps the first frame, drops an unchanged one, keeps a changed one', async () => {
  let next = shot(0)
  const t = await setup({ browserImage: () => next, page: () => null })
  try {
    await t.store.start()
    const r1 = await t.store.autoSnap()
    assert.equal(r1.frame?.file, 'frame-001.png')
    assert.equal(r1.frame?.auto, true)
    assert.equal(r1.frame?.source, 'browser')
    assert.equal(r1.frame?.captioned, true)
    next = shot(MIN_CELLS - 1) // a caret blink
    const r2 = await t.store.autoSnap()
    assert.equal(r2.frame, null)
    assert.equal(r2.session.frames.length, 1)
    next = shot(MIN_CELLS + 20) // a toast
    const r3 = await t.store.autoSnap()
    assert.equal(r3.frame?.file, 'frame-002.png')
    const s = await t.store.active()
    assert.equal(s?.frames.length, 2)
    const files = (await import('node:fs/promises')).readdir(path.join(t.store.dir, s!.id))
    assert.deepEqual((await files).filter((n) => n.startsWith('tick-') || n.startsWith('raw-')), [], 'no temp files left')
  } finally {
    await t.cleanup()
  }
})

test('autoSnap: no_session; falls back to window; a size change is a change', async () => {
  const t = await setup({ browser: { error: 'browser_no_tab' }, windowImage: () => shot(0, 1600, 1000) })
  try {
    await assert.rejects(t.store.autoSnap(), (e: ProofError) => e.code === 'no_session')
    await t.store.start()
    const r1 = await t.store.autoSnap()
    assert.equal(r1.frame?.source, 'window')
    assert.equal(r1.frame?.label, null)
    assert.equal((await t.store.autoSnap()).frame, null)
    const r3 = await t.store.autoSnap({ source: 'browser' }).catch((e: ProofError) => e)
    assert.ok(r3 instanceof ProofError && r3.code === 'capture_failed')
  } finally {
    await t.cleanup()
  }
})

test('autoSnap labels a browser frame with the page title when the page changed', async () => {
  let page = { url: 'http://localhost/login', title: 'Sign in' }
  let n = 0
  const t = await setup({ browserImage: () => shot((n++) * 50), page: () => page })
  try {
    await t.store.start()
    assert.equal((await t.store.autoSnap()).frame?.label, 'Sign in', 'first frame names its page')
    assert.equal((await t.store.autoSnap()).frame?.label, null, 'same page, new picture: number and time only')
    page = { url: 'http://localhost/home', title: 'Dashboard' }
    assert.equal((await t.store.autoSnap()).frame?.label, 'Dashboard')
    page = { url: 'http://localhost/home', title: 'Dashboard (2)' }
    assert.equal((await t.store.autoSnap()).frame?.label, 'Dashboard (2)', 'a title change counts too')
  } finally {
    await t.cleanup()
  }
})

test('an explicit snap updates the last kept signature, so the recorder does not repeat it', async () => {
  let next = shot(0)
  const t = await setup({ browserImage: () => next, page: () => ({ url: 'u', title: 'T' }) })
  try {
    await t.store.start({ auto: true })
    const s = await t.store.snap({ label: 'Key moment', source: 'browser' })
    assert.equal(s.frame.auto, false)
    assert.equal(s.frame.label, 'Key moment')
    const r = await t.store.autoSnap()
    assert.equal(r.frame, null, 'same picture as the snap')
    next = shot(100)
    assert.equal((await t.store.autoSnap()).frame?.label, null, 'page unchanged since the snap: no title label')
  } finally {
    await t.cleanup()
  }
})

test('autoSnap without ffmpeg compares file bytes', async () => {
  let next = shot(0)
  const t = await setup({ noFfmpeg: true, browserImage: () => next, page: () => null })
  try {
    await t.store.start()
    const r1 = await t.store.autoSnap()
    assert.equal(r1.frame?.captioned, false)
    assert.ok(r1.warnings.length > 0)
    assert.equal((await t.store.autoSnap()).frame, null, 'identical bytes')
    next = shot(1)
    assert.ok((await t.store.autoSnap()).frame, 'any byte change is a change')
  } finally {
    await t.cleanup()
  }
})

test('finish, cancel and start --force stop the recorder before touching frames', async () => {
  const t = await setup({ browserImage: () => shot(0), page: () => null })
  try {
    await t.store.start({ auto: true })
    await t.store.autoSnap()
    const p = await t.store.finish()
    assert.equal(p.frameCount, 1)
    assert.deepEqual(t.log.slice(1), ['stop 5000 session-folder=true'])

    await t.store.start({ auto: true })
    await t.store.cancel()
    assert.equal(t.log.at(-1), 'stop 5001 session-folder=true')
    assert.equal(t.alive.size, 0)

    await t.store.start({ auto: true })
    await t.store.start({ auto: true, force: true })
    assert.deepEqual(t.log.slice(-2), ['stop 5002 session-folder=true', `spawn 5003 ${(await t.store.active())!.id} {"intervalMs":1000,"source":"auto","maxFrames":120,"maxSeconds":600}`])
    assert.deepEqual([...t.alive], [5003])
  } finally {
    await t.cleanup()
  }
})

test('finish picks up the frame the recorder wrote while it was being stopped', async () => {
  const t = await setup({ browserImage: () => shot(0), page: () => null })
  try {
    await t.store.start({ auto: true })
    const store2 = createProofStore({ root: t.root, run: t.run, now: () => T0, isAlive: () => true, stopProcess: async () => {
      await t.store.autoSnap() // the recorder finishes its tick, then exits
    } })
    const p = await store2.finish()
    assert.equal(p.frameCount, 1)
  } finally {
    await t.cleanup()
  }
})

// ------------------------------------------------------------- the loop

function loopHarness() {
  let clock = T0
  const sleeps: number[] = []
  const ctrl = new AbortController()
  return {
    ctrl,
    sleeps,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms
    },
    sleep: async (ms: number) => {
      sleeps.push(ms)
      clock += ms
    },
  }
}

const tickOk = (frame: boolean): AutoSnapResult => ({ session: {} as Session, frame: frame ? ({} as AutoSnapResult['frame']) : null, warnings: [] })

test('loop: interval is measured from tick start, ticks never overlap', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    let ticks = 0
    let running = false
    const exit = await recordLoop({
      store: t.store,
      sessionId: s.id,
      settings: { ...settings, maxSeconds: 5 },
      now: h.now,
      sleep: h.sleep,
      signal: h.ctrl.signal,
      tick: async () => {
        assert.equal(running, false)
        running = true
        h.advance(300) // a capture takes 300 ms
        running = false
        return tickOk(++ticks % 2 === 1)
      },
    })
    assert.equal(exit.reason, 'max_seconds')
    assert.deepEqual(new Set(h.sleeps), new Set([700]))
    assert.equal(exit.ticks, 5)
    assert.equal(exit.kept, 3)
    const stored = JSON.parse(await readFile(path.join(t.store.dir, s.id, 'session.json'), 'utf8')) as Session
    assert.deepEqual(stored.recorderStopped, { reason: 'reached 5 s', at: h.now() })
  } finally {
    await t.cleanup()
  }
})

test('loop: stops at maxFrames', async () => {
  const t = await setup({ browserImage: (() => { let n = 0; return () => shot((n++) * 50) })(), page: () => null })
  try {
    const s = await t.store.start()
    const h = loopHarness()
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings: { ...settings, maxFrames: 3 }, now: h.now, sleep: h.sleep, signal: h.ctrl.signal })
    assert.equal(exit.reason, 'max_frames')
    assert.equal(exit.kept, 3)
    assert.equal((await t.store.active())?.frames.length, 3)
    assert.match((await t.store.active())?.recorderStopped?.reason ?? '', /3 frames/)
  } finally {
    await t.cleanup()
  }
})

test('loop: stops when active.json names another session, or the folder is gone', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    let n = 0
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, tick: async () => {
      if (++n === 2) await writeFile(path.join(t.store.dir, 'active.json'), JSON.stringify({ sessionId: 'other' }))
      return tickOk(false)
    } })
    assert.deepEqual(exit, { reason: 'session_ended', ticks: 2, kept: 0 })

    const s2 = await t.store.start({ force: true })
    const exit2 = await recordLoop({ store: t.store, sessionId: s2.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, tick: async () => {
      await rm(path.join(t.store.dir, s2.id), { recursive: true })
      return tickOk(false)
    } })
    assert.equal(exit2.reason, 'session_ended')
    assert.equal(exit2.ticks, 1)

    // autoSnap's no_session also ends it.
    const s3 = await t.store.start({ force: true })
    const exit3 = await recordLoop({ store: t.store, sessionId: s3.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, tick: async () => {
      throw new ProofError('no_session', 'gone')
    } })
    assert.equal(exit3.reason, 'session_ended')
  } finally {
    await t.cleanup()
  }
})

test('loop: a signal finishes the current tick, then stops', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    let finished = 0
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, tick: async () => {
      h.ctrl.abort() // SIGTERM arrives mid-tick
      await new Promise((r) => setTimeout(r, 5))
      finished++
      return tickOk(true)
    } })
    assert.equal(exit.reason, 'stopped')
    assert.equal(finished, 1)
    assert.equal(exit.kept, 1)
  } finally {
    await t.cleanup()
  }
})

test('loop: 5 failed captures in a row stop it and record why; a success resets the count', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    let n = 0
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, tick: async () => {
      n++
      if (n === 3) return tickOk(false)
      throw new ProofError('capture_failed', `no tab ${n}`)
    } })
    assert.equal(exit.reason, 'capture_failed')
    assert.equal(exit.ticks, 8)
    assert.equal(exit.detail, 'no tab 8')
    const active = await t.store.active()
    assert.equal(active?.recorderStopped?.reason, '5 captures in a row failed: no tab 8')
  } finally {
    await t.cleanup()
  }
})

test('default isAlive and stopProcess on a real child process', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await new Promise((r) => child.once('spawn', r))
  const pid = child.pid!
  assert.equal(defaultIsAlive(pid), true)
  const exited = new Promise((r) => child.once('exit', r))
  await defaultStopProcess(pid)
  await exited
  assert.equal(defaultIsAlive(pid), false)
  assert.equal(defaultIsAlive(2 ** 22 + 12345), false)
})
