import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import type { Annotation } from './annotations.ts'
import { createProofStore, realRun } from './proof-store.ts'
import { encodePng } from './sprites.ts'
import { fakeRun, tempRoot } from './test-helpers.ts'

const ffmpeg = process.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg'
const noFfmpeg = (await realRun(ffmpeg, ['-version'])).code !== 0 && 'ffmpeg unavailable'
const T0 = 10_000
const width = 128, height = 96
const box = { x: 10, y: 10, width: 20, height: 20 }

function gate() {
  let release!: () => void
  const reached = new Promise<void>(resolve => { release = resolve })
  return { reached, release }
}

interface Shot {
  at: number
  tone: number
  title: string
  beforeShot?: () => Promise<void>
  beforeRender?: () => Promise<void>
  beforeSignature?: () => Promise<void>
  busy?: () => boolean
}

async function rig() {
  const { root, cleanup } = await tempRoot()
  let clock = T0
  let next = 0
  const setClock = (at: number) => { clock = T0 + at }
  const ok = (result: unknown) => ({ code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result }) })
  const storeFor = (shot: Shot) => {
    const { run: fake } = fakeRun({
      page: () => ({ url: 'http://test/' + shot.title, title: shot.title }),
      override: async c => {
        if (c.cmd !== 'orca') return undefined
        if (c.args[0] === 'eval') {
          const expression = c.args[c.args.indexOf('--expression') + 1]
          if (expression.startsWith('(window[') && expression.endsWith('?.cleanup(), true)')) return ok({ result: 'true' })
          if (!expression.endsWith('?.verify()') && shot.busy?.()) return ok({ result: JSON.stringify({ busy: true }) })
          return ok({ result: JSON.stringify({ width, height, boxes: [box] }) })
        }
        if (c.args[0] !== 'screenshot') return undefined
        await shot.beforeShot?.()
        const file = path.join(root, `shot-${next++}.png`)
        const pixels = Buffer.alloc(width * height * 4)
        for (let i = 0; i < pixels.length; i += 4) pixels.set([shot.tone, shot.tone, shot.tone, 255], i)
        await writeFile(file, encodePng(width, height, pixels))
        setClock(shot.at)
        return ok({ path: file })
      },
    })
    return createProofStore({
      root, now: () => clock, orcaBin: 'orca', gitBin: 'git', ffmpegBin: ffmpeg,
      run: async (cmd, args, opts) => {
        if (cmd === ffmpeg) {
          if (args.includes('rgba') && args.includes('rawvideo')) await shot.beforeRender?.()
          if (args.includes('scale=96:54:flags=area,format=gray')) await shot.beforeSignature?.()
          return realRun(cmd, args, opts)
        }
        return fake(cmd, args, opts)
      },
      spawnRecorder: () => 42, isAlive: () => true, isRecorderProcess: async () => true, stopProcess: async () => {},
    })
  }
  return { root, cleanup, storeFor, setClock }
}

test('fixed boxes: a delayed explicit screenshot sorts after an auto capture that actually acquired first', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const entered = gate(), release = gate()
  t.after(release.release)
  const explicit = r.storeFor({ at: 300, tone: 200, title: 'Explicit', beforeShot: async () => { entered.release(); await release.reached } })
  const automatic = r.storeFor({ at: 200, tone: 40, title: 'Auto' })
  await explicit.start({ auto: true, annotations: [{ kind: 'outline', box }] })
  r.setClock(10)
  const delayed = explicit.snap({ label: 'Explicit' })
  await entered.reached
  r.setClock(20)
  const earlier = await automatic.autoSnap()
  release.release()
  const later = await delayed
  const frames = (await explicit.active())!.frames
  assert.deepEqual(frames.map(f => [f.at, f.label]), [[T0 + 200, 'Auto'], [T0 + 300, 'Explicit']])
  assert.equal(earlier.frame?.at, T0 + 200)
  assert.equal(later.frame.at, T0 + 300)
})

test('fixed boxes: a late annotated result cannot regress the newest signature or erase a return transition', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const entered = gate(), release = gate()
  t.after(release.release)
  const first = r.storeFor({ at: 100, tone: 40, title: 'A' })
  const middle = r.storeFor({ at: 200, tone: 200, title: 'B', beforeRender: async () => { entered.release(); await release.reached } })
  const latest = r.storeFor({ at: 300, tone: 40, title: 'A' })
  const repeated = r.storeFor({ at: 600, tone: 40, title: 'A' })
  const session = await first.start({ auto: true, annotations: [{ kind: 'outline', box }] })
  const seed = await first.autoSnap()
  const pending = middle.snap({ label: 'Intermediate' })
  await entered.reached
  const newest = await latest.autoSnap()
  assert.ok(newest.frame, 'keep the return to A even though an earlier B capture is still rendering')
  r.setClock(500)
  release.release()
  const late = await pending
  const s = (await latest.active())!
  assert.deepEqual(s.frames.map(f => [f.at, f.file]), [
    [T0 + 100, seed.frame!.file],
    [T0 + 200, late.frame.file],
    [T0 + 300, newest.frame.file],
  ])
  const page = JSON.parse(await readFile(path.join(latest.dir, session.id, 'page.json'), 'utf8'))
  assert.equal(page.title, 'A', 'late B did not overwrite metadata for later A')
  assert.equal((await repeated.autoSnap()).frame, null, 'late B did not replace newest signature')
  assert.ok(!(await readdir(latest.dir)).some(name => name.startsWith('.capture-')))
})

test('selector lease: an older invocation may acquire later, and an older acquisition may finish rendering last', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const busy = gate(), rendering = gate(), release = gate()
  t.after(release.release)
  let canAcquire = false
  const explicit = r.storeFor({
    at: 200, tone: 200, title: 'Later',
    busy: () => { if (!canAcquire) busy.release(); return !canAcquire },
  })
  const automatic = r.storeFor({
    at: 100, tone: 40, title: 'Earlier',
    beforeRender: async () => { canAcquire = true; rendering.release(); await release.reached },
  })
  const duplicate = r.storeFor({ at: 600, tone: 200, title: 'Later' })
  const annotations: Annotation[] = [{ kind: 'outline', selector: '#target' }]
  await explicit.start({ auto: true, annotations })
  r.setClock(10)
  const requestedFirst = explicit.snap({ label: 'Later' })
  await busy.reached
  r.setClock(20)
  const requestedSecond = automatic.autoSnap()
  await rendering.reached
  const later = await requestedFirst
  r.setClock(500)
  release.release()
  const earlier = await requestedSecond
  assert.ok(earlier.frame)
  assert.deepEqual((await explicit.active())!.frames.map(f => [f.at, f.file]), [
    [T0 + 100, earlier.frame.file],
    [T0 + 200, later.frame.file],
  ])
  assert.equal((await duplicate.autoSnap()).frame, null, 'signature still belongs to later acquisition')
})

test('an overlapping but proven later acquisition does not defeat ordinary annotated dedup', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const duplicateEntered = gate(), duplicateRelease = gate()
  const futureEntered = gate(), futureRelease = gate()
  t.after(duplicateRelease.release)
  t.after(futureRelease.release)
  const first = r.storeFor({ at: 100, tone: 40, title: 'A' })
  const duplicate = r.storeFor({
    at: 200, tone: 40, title: 'A',
    beforeRender: async () => { duplicateEntered.release(); await duplicateRelease.reached },
  })
  const future = r.storeFor({
    at: 300, tone: 200, title: 'B',
    beforeRender: async () => { futureEntered.release(); await futureRelease.reached },
  })
  await first.start({ auto: true, annotations: [{ kind: 'outline', box }] })
  await first.autoSnap()
  const duplicateResult = duplicate.autoSnap()
  await duplicateEntered.reached
  const futureResult = future.autoSnap()
  await futureEntered.reached
  duplicateRelease.release()
  assert.equal((await duplicateResult).frame, null)
  futureRelease.release()
  assert.equal((await futureResult).frame?.at, T0 + 300)
  assert.deepEqual((await first.active())!.frames.map(f => f.at), [T0 + 100, T0 + 300])
})

test('ordinary auto and per-step outlined snap share the acquisition clock even when the auto request starts first', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const entered = gate(), release = gate()
  t.after(release.release)
  const automatic = r.storeFor({ at: 3000, tone: 40, title: 'Automatic', beforeShot: async () => { entered.release(); await release.reached } })
  const explicit = r.storeFor({ at: 2000, tone: 200, title: 'Explicit' })
  await automatic.start({ auto: true })
  r.setClock(1000)
  const waiting = automatic.autoSnap()
  await entered.reached
  r.setClock(1500)
  const first = await explicit.snap({ label: 'Outlined action', annotations: [{ kind: 'outline', box }] })
  release.release()
  const second = await waiting
  assert.deepEqual((await automatic.active())!.frames.map(f => [f.at, f.timing, f.file]), [
    [T0 + 2000, 'acquisition', first.frame.file],
    [T0 + 3000, 'acquisition', second.frame!.file],
  ])
  assert.equal((await automatic.finish({ cursor: false })).durationMs, 3000)
})

test('ordinary earlier acquisition pending in signature processing protects a later return transition across stores', { skip: noFfmpeg, timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const entered = gate(), release = gate()
  t.after(release.release)
  const first = r.storeFor({ at: 100, tone: 40, title: 'A' })
  const middle = r.storeFor({ at: 200, tone: 200, title: 'B', beforeSignature: async () => { entered.release(); await release.reached } })
  const latest = r.storeFor({ at: 300, tone: 40, title: 'A' })
  const repeated = r.storeFor({ at: 600, tone: 40, title: 'A' })
  await first.start({ auto: true })
  await first.autoSnap()
  const waiting = middle.autoSnap()
  await entered.reached
  const newest = await latest.autoSnap()
  assert.ok(newest.frame, 'pending ordinary B may make the return to A meaningful')
  release.release()
  await waiting
  assert.deepEqual((await latest.active())!.frames.map(f => f.at), [T0 + 100, T0 + 200, T0 + 300])
  assert.equal((await repeated.autoSnap()).frame, null)
})

test('unannotated manual stills also use acquisition rather than request start', { timeout: 10_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const entered = gate(), release = gate()
  t.after(release.release)
  const waiting = r.storeFor({ at: 300, tone: 200, title: 'Later', beforeShot: async () => { entered.release(); await release.reached } })
  const other = r.storeFor({ at: 200, tone: 40, title: 'Earlier' })
  await waiting.start()
  r.setClock(10)
  const pending = waiting.snap({ label: 'Later' })
  await entered.reached
  const first = await other.snap({ label: 'Earlier' })
  release.release()
  const second = await pending
  assert.deepEqual((await waiting.active())!.frames.map(f => [f.at, f.file]), [
    [T0 + 200, first.frame.file], [T0 + 300, second.frame.file],
  ])
})

test('another live process publishes pending ordinary acquisition metadata before dedup', { skip: noFfmpeg, timeout: 15_000 }, async t => {
  const r = await rig()
  t.after(r.cleanup)
  const first = r.storeFor({ at: 100, tone: 40, title: 'A' })
  const latest = r.storeFor({ at: 300, tone: 40, title: 'A' })
  const repeated = r.storeFor({ at: 600, tone: 40, title: 'A' })
  await first.start({ auto: true })
  await first.autoSnap()
  const pixels = Buffer.alloc(width * height * 4)
  for (let i = 0; i < pixels.length; i += 4) pixels.set([200, 200, 200, 255], i)
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { writeFile } from 'node:fs/promises'
    import path from 'node:path'
    import { createProofStore, realRun } from ${JSON.stringify(new URL('./proof-store.ts', import.meta.url).href)}
    const root = process.argv[1]
    const wait = new Promise(resolve => process.once('message', resolve))
    const store = createProofStore({
      root, now: () => ${T0 + 200}, orcaBin: 'orca', ffmpegBin: ${JSON.stringify(ffmpeg)},
      run: async (cmd, args, opts) => {
        if (cmd === 'orca' && args[0] === 'screenshot') {
          const file = path.join(root,'child-shot.png')
          await writeFile(file, Buffer.from(${JSON.stringify(encodePng(width, height, pixels).toString('base64'))},'base64'))
          return { code:0, stdout:JSON.stringify({ok:true,result:{path:file}}), stderr:'' }
        }
        if (cmd === 'orca' && args[0] === 'tab' && args[1] === 'list') return { code:0, stdout:JSON.stringify({ok:true,result:{tabs:[{browserPageId:'p1',profileId:'iso',active:true}]}}), stderr:'' }
        if (cmd === 'orca' && args[0] === 'tab' && args[1] === 'profile') return { code:0, stdout:JSON.stringify({ok:true,result:{profiles:[{id:'iso',scope:'isolated',label:'Test'}]}}), stderr:'' }
        if (cmd === 'orca' && args[0] === 'tab') return { code:0, stdout:JSON.stringify({ok:true,result:{tab:{url:'http://test/B',title:'B'}}}), stderr:'' }
        if (args.includes('scale=96:54:flags=area,format=gray')) {
          process.send('pending')
          await wait
        }
        return realRun(cmd,args,opts)
      }
    })
    await store.autoSnap({source:'browser'})
    process.disconnect()
  `, r.root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  assert.equal(await Promise.race([
    once(child, 'message').then(([message]) => message),
    exited.then(() => 'exited early'),
  ]), 'pending')
  assert.ok((await latest.autoSnap()).frame, 'the pending B in another process protects the return to A')
  child.send('release')
  assert.deepEqual(await exited, [0, null])
  assert.deepEqual((await latest.active())!.frames.map(f => f.at), [T0 + 100, T0 + 200, T0 + 300])
  assert.equal((await repeated.autoSnap()).frame, null)
})
