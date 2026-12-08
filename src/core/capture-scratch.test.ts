import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { createProofStore, ProofError } from './proof-store.ts'
import { renderAnnotations } from './annotation-render.ts'
import type { CaptureEnv } from './capture.ts'
import { encodePng } from './sprites.ts'
import { fakeRun, tempRoot } from './test-helpers.ts'

const width = 16
const height = 16
const secret = Buffer.alloc(width * height * 4, 0xa7)
const png = encodePng(width, height, secret)
const redact = { kind: 'redact' as const, box: { x: 0, y: 0, width, height } }
const ownerScratch = (dir: string, pid: number) => path.join(dir, `.capture-${pid}-ABC123`)
const captureRoot = (rendererDir: string) => path.dirname(rendererDir)
const gone = (file: string) => assert.rejects(stat(file), { code: 'ENOENT' })

function isError(code: string) {
  return (err: unknown) => err instanceof ProofError && err.code === code
}

test('force-killed recorder scratch is scrubbed before failed finish and retry, without touching a live explicit capture', { timeout: 15_000 }, async (t) => {
  const { root, cleanup } = await tempRoot()
  let child: ChildProcess | undefined
  let exited: Promise<unknown> | undefined
  let childReady!: Promise<{ dir: string; input: string }>
  let stopCalls = 0
  let blockExplicit = false
  let failPalette = true
  let releaseExplicit = () => {}
  let explicitReady!: (dir: string) => void
  const explicitBlocked = new Promise<string>(resolve => { explicitReady = resolve })
  const explicitRelease = new Promise<void>(resolve => { releaseExplicit = resolve })
  t.after(async () => {
    releaseExplicit()
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
    await cleanup()
  })

  // A separate recorder process really runs autoSnap, then blocks after ffmpeg has
  // written sensitive decoded pixels. SIGKILL deliberately bypasses its finalizers.
  const childScript = `
    import path from 'node:path'
    import { writeFile } from 'node:fs/promises'
    import { createProofStore } from ${JSON.stringify(new URL('./proof-store.ts', import.meta.url).href)}
    const root = process.argv[1]
    const store = createProofStore({ root, orcaBin: 'orca', ffmpegBin: 'ffmpeg', run: async (cmd, args, opts) => {
      if (cmd === 'orca' && args.includes('--out')) {
        const input = args[args.indexOf('--out') + 1]
        await writeFile(input, Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64'))
        return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { path: input } }) }
      }
      if (cmd === 'ffmpeg' && args.at(-1) === 'pixels.rgba') {
        await writeFile(path.join(opts.cwd, 'pixels.rgba'), Buffer.alloc(${secret.length}, 0xa7))
        process.send({ dir: opts.cwd, input: args[args.indexOf('-i') + 1] })
        setInterval(() => {}, 1000)
        await new Promise(() => {})
      }
      throw new Error('Unexpected recorder command ' + cmd)
    } })
    await store.autoSnap({ source: 'window' })
  `
  const f = fakeRun({
    windowImage: () => png,
    override: async c => {
      if (c.cmd === 'ffmpeg' && c.args.at(-1) === 'pixels.rgba') {
        await writeFile(path.join(c.cwd!, 'pixels.rgba'), secret)
        if (blockExplicit) {
          explicitReady(c.cwd!)
          await explicitRelease
          return { code: 1, stdout: '', stderr: 'explicit capture failed' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
      if (c.cmd === 'ffmpeg' && c.args.some(a => a.startsWith('palettegen')) && failPalette) {
        // Even the failing encoder must never see the dead recorder's scratch.
        assert.ok(!(await readdir(store.dir)).some(name => name.startsWith(`.capture-${child!.pid}-`)))
        return { code: 1, stdout: '', stderr: 'palette failure' }
      }
    },
  })
  const store = createProofStore({
    root, run: f.run, orcaBin: 'orca', ffmpegBin: 'ffmpeg',
    spawnRecorder: () => {
      child = spawn(process.execPath, ['--input-type=module', '-e', childScript, root], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      exited = once(child, 'exit')
      childReady = Promise.race([
        once(child, 'message').then(([message]) => message as { dir: string; input: string }),
        exited.then(() => { throw new Error('Recorder exited before writing raw scratch') }),
      ])
      return child.pid!
    },
    isRecorderProcess: async () => true,
    stopProcess: async pid => {
      stopCalls++
      assert.equal(pid, child!.pid)
      child!.kill('SIGKILL')
      await exited
    },
  })
  const session = await store.start({ auto: true, source: 'window', annotations: [redact] })
  const committed = await store.snap({ source: 'window' })
  assert.equal(committed.frame.file, 'frame-001.png')
  const committedPath = path.join(store.dir, session.id, committed.frame.file)
  const committedBytes = await readFile(committedPath)
  assert.notDeepEqual(committedBytes, png)

  const interrupted = await childReady
  const abandoned = captureRoot(interrupted.dir)
  assert.equal(path.dirname(abandoned), store.dir)
  assert.equal(path.dirname(interrupted.input), abandoned)
  assert.deepEqual(await readFile(interrupted.input), png)
  assert.deepEqual(await readFile(path.join(interrupted.dir, 'pixels.rgba')), secret)
  if (process.platform !== 'win32') assert.equal((await stat(abandoned)).mode & 0o777, 0o700)

  blockExplicit = true
  const pending = assert.rejects(store.snap({ source: 'window' }), isError('capture_failed'))
  const explicitDir = captureRoot(await explicitBlocked)
  assert.equal(path.dirname(explicitDir), store.dir)
  assert.notEqual(explicitDir, abandoned)
  assert.deepEqual(await readFile(path.join(explicitDir, 'capture.png')), png)

  await assert.rejects(store.finish({ fps: 1 }), isError('encode_failed'))
  assert.equal(stopCalls, 1)
  await gone(abandoned)
  assert.deepEqual(await readFile(path.join(explicitDir, 'capture.png')), png)
  assert.deepEqual(await readFile(committedPath), committedBytes)
  assert.equal((await store.active())?.id, session.id)

  failPalette = false
  const proof = await store.finish({ fps: 1, keepFrames: true })
  assert.equal(proof.frameCount, 1)
  assert.equal(stopCalls, 1)
  assert.deepEqual(await readdir(path.join(store.dir, session.id)), ['frame-001.png', 'session.json'])
  assert.deepEqual(await readFile(committedPath), committedBytes)
  // Successful keepFrames cleanup is scoped to the session, not another live capture.
  assert.deepEqual(await readFile(path.join(explicitDir, 'capture.png')), png)
  releaseExplicit()
  await pending
  await gone(explicitDir)
  assert.ok(!(await readdir(store.dir)).some(name => name.startsWith('.capture-')))
})

test('early failed finish scrubs dead owners but preserves running recorders and live explicit scratch', async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const recorder = 50501
  const explicit = 50502
  const stale = 50503
  const alive = new Set([recorder, explicit])
  let stopCalls = 0
  const f = fakeRun()
  const store = createProofStore({
    root, run: f.run, orcaBin: 'orca', ffmpegBin: 'ffmpeg',
    spawnRecorder: () => recorder,
    isAlive: pid => alive.has(pid),
    isRecorderProcess: async () => true,
    stopProcess: async () => { stopCalls++ },
  })
  const session = await store.start({ auto: true, source: 'window', annotations: [redact] })
  const folders = [recorder, explicit, stale].map(pid => ownerScratch(store.dir, pid))
  for (const folder of folders) {
    await mkdir(folder, { mode: 0o700 })
    await writeFile(path.join(folder, 'capture.png'), png)
  }
  const unowned = path.join(store.dir, session.id, 'tick-12345678.png')
  await writeFile(unowned, png)
  await assert.rejects(store.finish(), isError('no_frames'))
  await gone(folders[2])
  assert.deepEqual(await readFile(path.join(folders[0], 'capture.png')), png)
  assert.deepEqual(await readFile(path.join(folders[1], 'capture.png')), png)
  assert.equal(stopCalls, 0)

  alive.delete(recorder)
  await assert.rejects(store.finish({ maxWidth: 1 }), isError('invalid'))
  await gone(folders[0])
  assert.deepEqual(await readFile(path.join(folders[1], 'capture.png')), png)
  assert.deepEqual(await readFile(unowned), png, 'never guess ownership of legacy temporary names')
  assert.equal(stopCalls, 0)
})

test('discardable capture removes raw PNG and decoded bytes before slow text rendering', async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const input = path.join(root, 'capture.png')
  await writeFile(input, png)
  let checked = false
  const env: CaptureEnv = { root, orcaBin: 'orca', ffmpegBin: 'ffmpeg', pluginKey: '', run: async (_cmd, args, opts) => {
    const cwd = opts!.cwd!
    if (args.at(-1) === 'pixels.rgba') {
      await writeFile(path.join(cwd, 'pixels.rgba'), secret)
      return { code: 0, stdout: '', stderr: '' }
    }
    assert.ok(args.includes('-vf'))
    await gone(input)
    await gone(path.join(cwd, 'pixels.rgba'))
    assert.notDeepEqual(await readFile(path.join(cwd, 'painted.png')), png)
    checked = true
    return { code: 1, stdout: '', stderr: 'text renderer failed' }
  } }
  await assert.rejects(renderAnnotations(env, input, [redact, { kind: 'text', text: 'label' }], { discardSource: true }), /rendering failed/)
  assert.ok(checked)
  assert.deepEqual(await readdir(root), [])
})

test('ffmpeg-missing finish still removes a dead owner scratch before returning the validation error', async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const { run } = fakeRun({ noFfmpeg: true })
  const store = createProofStore({ root, run, ffmpegBin: 'ffmpeg', isAlive: () => false })
  const session = await store.start()
  const file = path.join(root, 'user-file.png')
  await writeFile(file, png)
  await store.snap({ file })
  const scratch = ownerScratch(store.dir, 50504)
  await mkdir(scratch, { mode: 0o700 })
  await writeFile(path.join(scratch, 'capture.png'), png)
  await assert.rejects(store.finish(), isError('ffmpeg_missing'))
  await gone(scratch)
  assert.deepEqual(await readFile(file), png)
  assert.deepEqual(await readFile(path.join(store.dir, session.id, 'frame-001.png')), png)
})
