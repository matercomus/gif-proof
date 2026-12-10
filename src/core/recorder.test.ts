import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createProofStore, defaultIsAlive, defaultStopProcess, ProofError } from './proof-store.ts'
import { POINTER_EVERY_MS, recordLoop, stopReason, type RecordSettings } from './recorder.ts'
import { CELL_DELTA, MIN_CELLS, changedCells, signatureArgs, visiblyChanged } from './ffmpeg.ts'
import type { AutoSnapResult, Session } from './types.ts'
import { fakeRun, shot, tempRoot, type FakeOptions } from './test-helpers.ts'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { pointerEvalArgs } from './pointer.ts'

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
    isRecorderProcess: async () => true,
    stopProcess: async (pid) => {
      // What the recorder would see: is its session's folder still there when it is stopped?
      const id = JSON.parse(await readFile(path.join(root, '.gif-proofs/active.json'), 'utf8').catch(() => '{}')).sessionId
      log.push(`stop ${pid} session-folder=${id ? existsSync(path.join(root, '.gif-proofs', id)) : 'none'}`)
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
    assert.deepEqual({ ...d.recorder, pid: 0 }, { pid: 0, startedAt: T0, intervalMs: 250, source: 'auto', maxFrames: 600, maxSeconds: 600 })
    await assert.rejects(t.store.start({ auto: true, force: true, intervalMs: 90 }), (e: ProofError) => e.code === 'invalid')
    assert.equal((await t.store.start({ force: true })).recorder, null, 'manual start spawns nothing')
  } finally {
    await t.cleanup()
  }
})

test('autoSnap keeps the first frame, drops an unchanged one, keeps a changed one', async () => {
  let next = shot(0)
  const t = await setup({ browserImage: () => next, page: () => null })
  try {
    const session = await t.store.start()
    const r1 = await t.store.autoSnap()
    assert.equal(r1.frame?.file, 'frame-001.png')
    assert.equal(r1.frame?.auto, true)
    assert.equal(r1.frame?.source, 'browser')
    next = shot(MIN_CELLS - 1) // a caret blink
    const pageCalls = t.calls.filter(c => c.cmd === 'orca' && c.args[0] === 'tab' && c.args[1] === 'current').length
    const sessionFile = path.join(t.store.dir, session.id, 'session.json')
    const inode = (await stat(sessionFile)).ino
    const r2 = await t.store.autoSnap()
    assert.equal(r2.frame, null)
    assert.equal(r2.session.frames.length, 1)
    assert.equal(t.calls.filter(c => c.cmd === 'orca' && c.args[0] === 'tab' && c.args[1] === 'current').length, pageCalls, 'dedup skips page query')
    assert.equal((await stat(sessionFile)).ino, inode, 'dedup does not rewrite session metadata')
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
    await t.store.autoSnap()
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
    assert.deepEqual(t.log.slice(-2), ['stop 5002 session-folder=true', `spawn 5003 ${(await t.store.active())!.id} {"intervalMs":250,"source":"auto","maxFrames":600,"maxSeconds":600}`])
    assert.deepEqual([...t.alive], [5003])
  } finally {
    await t.cleanup()
  }
})

test('finish picks up the frame the recorder wrote while it was being stopped', async () => {
  let picture = 0
  const t = await setup({ browserImage: () => shot(picture), page: () => null })
  try {
    await t.store.start({ auto: true })
    await t.store.autoSnap()
    picture = 100
    const store2 = createProofStore({ root: t.root, run: t.run, now: () => T0, isAlive: () => true, isRecorderProcess: async () => true, stopProcess: async () => {
      await t.store.autoSnap() // the recorder finishes its tick, then exits
    } })
    const p = await store2.finish()
    assert.equal(p.frameCount, 2)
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

test('loop at overlap 1: interval is measured from tick start, ticks never overlap', async () => {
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
      overlap: 1,
      pointer: null,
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
    assert.deepEqual(stored.recorderStopped, { code: 'max_seconds', reason: 'It reached its time limit of 5 seconds.', at: h.now() })
  } finally {
    await t.cleanup()
  }
})

test('loop: stops at maxFrames', async () => {
  const t = await setup({ browserImage: (() => { let n = 0; return () => shot((n++) * 50) })(), page: () => null })
  try {
    const s = await t.store.start()
    const h = loopHarness()
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings: { ...settings, maxFrames: 3 }, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null })
    assert.equal(exit.reason, 'max_frames')
    assert.equal(exit.kept, 3)
    assert.equal((await t.store.active())?.frames.length, 3)
    assert.equal((await t.store.active())?.recorderStopped?.code, 'max_frames')
    assert.equal((await t.store.active())?.recorderStopped?.reason, 'It reached its limit of 3 frames.')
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
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
      if (++n === 2) await writeFile(path.join(t.store.dir, 'active.json'), JSON.stringify({ sessionId: 'other' }))
      return tickOk(false)
    } })
    assert.deepEqual(exit, { reason: 'session_ended', ticks: 2, kept: 0 })

    const s2 = await t.store.start({ force: true })
    const exit2 = await recordLoop({ store: t.store, sessionId: s2.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
      await rm(path.join(t.store.dir, s2.id), { recursive: true })
      return tickOk(false)
    } })
    assert.equal(exit2.reason, 'session_ended')
    assert.equal(exit2.ticks, 1)

    // autoSnap's no_session also ends it.
    const s3 = await t.store.start({ force: true })
    const exit3 = await recordLoop({ store: t.store, sessionId: s3.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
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
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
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
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
      n++
      if (n === 3) return tickOk(false)
      throw new ProofError('capture_failed', `no tab ${n}`)
    } })
    assert.equal(exit.reason, 'capture_failed')
    assert.equal(exit.ticks, 8)
    assert.equal(exit.detail, 'no tab 8')
    const active = await t.store.active()
    assert.equal(active?.recorderStopped?.code, 'capture_failed')
    // A sentence a user can read; the raw error stays out of it.
    assert.equal(active?.recorderStopped?.reason, stopReason('capture_failed', settings))
    assert.doesNotMatch(active?.recorderStopped?.reason ?? '', /no tab/)
  } finally {
    await t.cleanup()
  }
})

test('loop: a recorder refused a personal-profile tab stops and says why', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    const why = 'Refusing to record the Orca tab p1: it uses the "Default" browser profile, which holds your own sign-ins.'
    const exit = await recordLoop({ store: t.store, sessionId: s.id, settings, now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 1, pointer: null, tick: async () => {
      throw new ProofError('invalid', why)
    } })
    assert.equal(exit.reason, 'capture_failed')
    assert.equal((await t.store.active())?.recorderStopped?.reason, why)
  } finally {
    await t.cleanup()
  }
})

// ------------------------------------------------------------- overlap and ordering

const okShot = (file: string) => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result: { format: 'png', path: file } }), stderr: '' })

function gate() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

/** A store whose captures can be released in a predetermined acquisition order. */
async function overlapSetup(images: Buffer[], delays?: number[]) {
  const { root, cleanup } = await tempRoot()
  let n = 0
  let clock = T0
  const entered = images.map(() => gate())
  const release = images.map(() => gate())
  const f = fakeRun({
    page: () => null,
    override: async c => {
      if (c.cmd !== 'orca' || c.args[0] !== 'screenshot') return undefined
      const k = n++
      const file = path.join(root, `shot-${k}.png`)
      await writeFile(file, images[k] ?? images[images.length - 1])
      entered[k]?.release()
      if (delays) await new Promise(r => setTimeout(r, delays[k] ?? 0))
      else await release[k].reached
      return okShot(file)
    },
  })
  const store = createProofStore({ root, run: f.run, now: () => (clock += 100), ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
  return { store, root, entered, release, cleanup: async () => { release.forEach(g => g.release()); await cleanup() }, ...f }
}

test('overlap: acquisition order retains a return transition even when the first request returns last', { timeout: 10_000 }, async () => {
  const t = await overlapSetup([shot(0), shot(0), shot(80)])
  try {
    const session = await t.store.start()
    const a = t.store.autoSnap({ source: 'browser' })
    await t.entered[0].reached
    const b = t.store.autoSnap({ source: 'browser' })
    await t.entered[1].reached
    const c = t.store.autoSnap({ source: 'browser' })
    await t.entered[2].reached
    t.release[1].release()
    assert.equal((await b).frame?.file, 'frame-001.png')
    t.release[2].release()
    assert.equal((await c).frame?.file, 'frame-002.png')
    t.release[0].release()
    assert.equal((await a).frame?.file, 'frame-003.png', 'return to A is distinct from the first A')
    const frames = (await t.store.active())!.frames
    assert.deepEqual(frames.map(f => f.at), [T0 + 200, T0 + 300, T0 + 400])
    const images = await Promise.all(frames.map(f => readFile(path.join(t.store.dir, session.id, f.file))))
    assert.deepEqual(images, [shot(0), shot(80), shot(0)])
  } finally {
    await t.cleanup()
  }
})

test('overlap three: unchanged pictures drop while earlier requests are still acquiring, without rewriting the timeline', { timeout: 10_000 }, async () => {
  const t = await overlapSetup([shot(0), shot(0), shot(0)])
  try {
    const session = await t.store.start()
    const a = t.store.autoSnap({ source: 'browser' })
    await t.entered[0].reached
    const b = t.store.autoSnap({ source: 'browser' })
    await t.entered[1].reached
    const c = t.store.autoSnap({ source: 'browser' })
    await t.entered[2].reached
    t.release[1].release()
    assert.ok((await b).frame)
    const meta = path.join(t.store.dir, session.id, 'session.json')
    const inode = (await stat(meta)).ino
    const pageCalls = t.calls.filter(call => call.cmd === 'orca' && call.args[0] === 'tab' && call.args[1] === 'current').length
    t.release[2].release()
    assert.equal((await c).frame, null, 'an unacquired pending request is not a prior picture')
    t.release[0].release()
    assert.equal((await a).frame, null)
    assert.equal((await t.store.active())!.frames.length, 1)
    assert.equal((await stat(meta)).ino, inode)
    assert.equal(t.calls.filter(call => call.cmd === 'orca' && call.args[0] === 'tab' && call.args[1] === 'current').length, pageCalls)
    assert.equal((await t.store.finish({ cursor: false })).durationMs, 2000, 'a static image keeps its nominal final hold')
  } finally {
    await t.cleanup()
  }
})

test('overlap: a failed capture does not block the ones after it', async () => {
  const t = await overlapSetup([shot(0), shot(40)], [30, 0])
  try {
    await t.store.start()
    const results = await Promise.allSettled([
      t.store.autoSnap({ source: 'browser' }),
      t.store.autoSnap({ source: 'browser' }),
    ])
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled'])
    // Now one that throws in the middle of three.
    const t2 = await tempRoot()
    let n = 0
    const f2 = fakeRun({
      page: () => null,
      override: async (c) => {
        if (c.cmd !== 'orca' || c.args[0] !== 'screenshot') return undefined
        const i = n++
        await new Promise((r) => setTimeout(r, i === 0 ? 30 : 0))
        if (i === 1) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'browser_no_tab', message: 'x' } }), stderr: '' }
        const file = path.join(tmpdir(), `fake-shot-${process.pid}-f${i}.png`)
        await writeFile(file, shot(i * 40))
        return okShot(file)
      },
    })
    let clock = T0
    const store2 = createProofStore({ root: t2.root, run: f2.run, now: () => (clock += 100), ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
    try {
      await store2.start()
      const r = await Promise.allSettled([0, 1, 2].map(() => store2.autoSnap({ source: 'browser' })))
      // Which call reaches `orca screenshot` second depends on scheduling under load, so count.
      assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'fulfilled', 'rejected'])
      assert.deepEqual((await store2.active())!.frames.map((f) => f.file), ['frame-001.png', 'frame-002.png'])
    } finally {
      await t2.cleanup()
    }
  } finally {
    await t.cleanup()
  }
})

test('loop: at most `overlap` captures in flight, one started every interval', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const h = loopHarness()
    let inFlight = 0
    let most = 0
    const exit = await recordLoop({
      store: t.store, sessionId: s.id, settings: { ...settings, intervalMs: 250, maxSeconds: 3 },
      now: h.now, sleep: h.sleep, signal: h.ctrl.signal, overlap: 3, pointer: null,
      tick: async () => {
        most = Math.max(most, ++inFlight)
        await new Promise((r) => setTimeout(r, 15)) // slower than the (instant) interval
        inFlight--
        return tickOk(false)
      },
    })
    assert.equal(exit.reason, 'max_seconds')
    assert.equal(most, 3)
    assert.equal(exit.ticks, 12)
    assert.equal(inFlight, 0, 'it waited for every capture before it stopped')
  } finally {
    await t.cleanup()
  }
})

// ------------------------------------------------------------- the pointer

test('loop: the pointer is read for browser captures only, and its failures are ignored', async () => {
  const t = await setup()
  try {
    const run = async (source: RecordSettings['source'], pointer: () => Promise<unknown>) => {
      const s = await t.store.start({ force: true })
      const h = loopHarness()
      return recordLoop({
        store: t.store, sessionId: s.id, settings: { ...settings, source, intervalMs: 250, maxSeconds: 2 },
        // The pointer loop's waits take real time and leave the clock alone, so captures set the pace.
        now: h.now, sleep: async (ms) => (ms === POINTER_EVERY_MS ? new Promise((r) => setTimeout(r, 2)) : h.sleep(ms)),
        signal: h.ctrl.signal, overlap: 1, pointer,
        tick: async () => {
          await new Promise((r) => setTimeout(r, 1))
          return { session: {} as Session, frame: { source: source === 'window' ? 'window' : 'browser' } as AutoSnapResult['frame'], warnings: [] }
        },
      })
    }
    let calls = 0
    const browser = await run('browser', async () => {
      calls++
      throw new Error('eval timed out')
    })
    assert.equal(browser.reason, 'max_seconds', 'a failing drain never stops the recorder')
    assert.ok(calls > 0)
    for (const source of ['window', 'file'] as const) {
      let n = 0
      await run(source, async () => void n++)
      assert.equal(n, 0, `no eval for ${source}`)
    }
    let n = 0
    await run('auto', async () => void n++)
    assert.ok(n > 0, 'auto reads the pointer once a browser frame was kept')
  } finally {
    await t.cleanup()
  }
})

test('pollPointer drains through orca eval, thins, and stores; every failure is silent', async () => {
  let reply: () => { code: number; stdout: string; stderr: string } | Promise<never> = () => ({ code: 0, stdout: '', stderr: '' })
  const { root, cleanup } = await tempRoot()
  const f = fakeRun({ override: async (c) => (c.cmd === 'orca' && c.args[0] === 'eval' ? reply() : undefined) })
  let clock = T0 - 1000 // the session starts before the events below
  const store = createProofStore({ root, run: f.run, now: () => clock, ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
  const drain = (ev: unknown[], pageNow = T0) =>
    ({ code: 0, stdout: JSON.stringify({ ok: true, result: { result: JSON.stringify({ w: 1000, h: 800, now: pageNow, ev }), origin: 'x' } }), stderr: '' })
  try {
    const s = await store.start()
    clock = T0
    reply = () => drain([
      { k: 'move', x: 1, y: 1, t: T0 - 900 },
      { k: 'move', x: 2, y: 1, t: T0 - 800 }, // too soon and too close
      { k: 'move', x: 300, y: 200, t: T0 - 500 },
      { k: 'input', x: 400.4, y: 100.6, t: T0 - 400 },
      { k: 'input', x: 400.4, y: 100.6, t: T0 - 300 }, // same field, same burst
      { k: 'click', x: 500, y: 600, t: T0 - 100 },
      { k: 'bogus', x: 1, y: 1, t: T0 },
    ])
    assert.equal(await store.pollPointer(s.id), 4)
    assert.deepEqual(f.of('orca').at(-1)!.args, pointerEvalArgs(root, 'p1'))
    const p = (await store.active())!.pointer
    assert.deepEqual(p.map((e) => [e.kind, e.x, e.y, e.at]), [
      ['move', 1, 1, T0 - 900], ['move', 300, 200, T0 - 500], ['input', 400, 101, T0 - 400], ['click', 500, 600, T0 - 100],
    ])
    assert.deepEqual(p[0].viewport, { width: 1000, height: 800 })

    // A page clock 5 s ahead is moved onto ours.
    reply = () => drain([{ k: 'click', x: 1, y: 1, t: T0 + 5000 }], T0 + 5000)
    assert.equal(await store.pollPointer(s.id), 1)
    assert.equal((await store.active())!.pointer.at(-1)!.at, T0)

    const before = (await store.active())!.pointer.length
    for (const bad of [
      () => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'browser_no_tab' } }), stderr: '' }),
      () => ({ code: 0, stdout: 'not json', stderr: '' }),
      () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { result: '"nope"' } }), stderr: '' }),
      () => Promise.reject(new Error('timed out')),
    ]) {
      reply = bad
      assert.equal(await store.pollPointer(s.id), 0)
    }
    assert.equal((await store.active())!.pointer.length, before)
    assert.equal(await store.pollPointer('no-such-session'), 0)
    clock += 1
  } finally {
    await cleanup()
  }
})

test('Linux recorder shutdown checks the live CLI, command, session and project before signalling', { skip: process.platform !== 'linux' }, async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const bin = path.join(root, 'test checkout', 'bin')
  await mkdir(bin, { recursive: true })
  for (const name of ['gif-proof', 'orca-gif-proof', 'other']) {
    await writeFile(path.join(bin, name), 'setInterval(() => {}, 1000)')
  }
  const alias = path.join(root, 'project-link')
  await symlink(root, alias)
  for (const [launcher, command, wrongSession, recorderRoot, expectStop] of [
    ['gif-proof', 'record', false, root, true],
    ['orca-gif-proof', 'record', false, root, true],
    ['gif-proof', 'record', false, alias, true],
    ['other', 'record', false, root, false],
    ['gif-proof', 'other', false, root, false],
    ['gif-proof', 'record', true, root, false],
    ['gif-proof', 'record', false, root + '-other', false],
  ] as const) {
    const store = createProofStore({
      root: recorderRoot === alias ? alias : root, run: fakeRun().run,
      spawnRecorder: session => {
        const child = spawn(process.execPath, [
          path.join(bin, launcher), command, '--session', wrongSession ? session.id + '-other' : session.id,
          '--root', recorderRoot,
        ], { stdio: 'ignore' })
        t.after(() => { child.kill() })
        return child.pid!
      },
    })
    const session = await store.start({ auto: true })
    await createProofStore({ root, run: fakeRun().run }).cancel()
    assert.equal(defaultIsAlive(session.recorder!.pid), !expectStop, `${launcher} ${command} ${recorderRoot}`)
  }
})

test('recorder shutdown rechecks ownership before escalating after the grace period', { skip: process.platform === 'win32' }, async t => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.send('ready'); setInterval(() => {}, 1000)"], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  t.after(() => { child.kill('SIGKILL') })
  await new Promise(resolve => child.once('message', resolve))
  let checks = 0
  await defaultStopProcess(child.pid!, defaultIsAlive, 25, async () => ++checks === 1)
  assert.equal(checks, 2)
  assert.ok(defaultIsAlive(child.pid!))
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

test('review 6: a recorder that stops by itself stops the screen recording; a signal or a gone session does not', async () => {
  const t = await setup()
  try {
    const s = await t.store.start()
    const cases: { want: boolean; run: (store: Parameters<typeof recordLoop>[0]['store']) => Promise<unknown> }[] = [
      // max_seconds: the clock is past the limit at the first check.
      { want: true, run: (store) => { let clock = T0; return recordLoop({ store, sessionId: s.id, settings, now: () => (clock += 700_000), sleep: async () => {}, overlap: 1, pointer: null, tick: async () => tickOk(false) }) } },
      // capture_failed.
      { want: true, run: (store) => recordLoop({ store, sessionId: s.id, settings, sleep: async () => {}, overlap: 1, pointer: null, tick: async () => { throw new ProofError('capture_failed', 'x') } }) },
      // stopped by a signal: finish, cancel or start --force deal with the video.
      { want: false, run: (store) => { const c = new AbortController(); c.abort(); return recordLoop({ store, sessionId: s.id, settings, signal: c.signal, sleep: async () => {}, overlap: 1, pointer: null, tick: async () => tickOk(false) }) } },
    ]
    for (const c of cases) {
      const calls: string[] = []
      await c.run({ dir: t.store.dir, autoSnap: t.store.autoSnap, stopVideo: async (id: string) => void calls.push(id) })
      assert.deepEqual(calls, c.want ? [s.id] : [], `want ${c.want}`)
    }
  } finally {
    await t.cleanup()
  }
})

test('review 1: pollPointer drops events from before the session started', async () => {
  const { root, cleanup } = await tempRoot()
  const drain = (ev: unknown[]) => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { result: JSON.stringify({ w: 1000, h: 800, now: T0 + 2000, ev }) } }), stderr: '' })
  const f = fakeRun({ override: async (c) => (c.cmd === 'orca' && c.args[0] === 'eval' ? drain([
    { k: 'click', x: 10, y: 10, t: T0 - 60_000 }, // left in sessionStorage by an earlier session
    { k: 'click', x: 500, y: 600, t: T0 + 1000 },
  ]) : undefined) })
  let clock = T0
  const store = createProofStore({ root, run: f.run, now: () => clock, ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
  try {
    const s = await store.start()
    clock = T0 + 2000
    assert.equal(await store.pollPointer(s.id), 1)
    assert.deepEqual((await store.active())!.pointer.map((e) => [e.x, e.at]), [[500, T0 + 1000]])
  } finally {
    await cleanup()
  }
})
