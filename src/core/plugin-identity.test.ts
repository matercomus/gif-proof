import assert from 'node:assert/strict'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeRun, pngBytes, tempRoot } from './test-helpers.ts'
import { createProofStore } from './proof-store.ts'
import { resolvePluginKey } from './plugin-identity.ts'
import type { Session } from './types.ts'

const core = fileURLToPath(new URL('./', import.meta.url))
const hash = 'a'.repeat(64)

test('detached automatic window capture preserves explicit key precedence over the parent environment', { skip: process.platform === 'win32' }, async (t) => {
  const { root, cleanup } = await tempRoot()
  const keys = ['ORCA_CLI_COMMAND', 'ORCA_GIF_PROOF_FFMPEG', 'ORCA_GIF_PROOF_PLUGIN_KEY'] as const
  const previous = new Map(keys.map(key => [key, process.env[key]]))
  const orca = path.join(root, 'fake-orca.cjs')
  const calls = path.join(root, 'window-calls.jsonl')
  const png = pngBytes(80, 60)
  const explicitKey = 'explicit-owner.agent-gif-proof'
  const inheritedKey = 'inherited-owner.agent-gif-proof'
  const store = createProofStore({ root, pluginKey: explicitKey, run: fakeRun().run })
  t.after(async () => {
    try { await store.cancel() } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await cleanup()
    }
  })
  await writeFile(orca, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] !== 'plugin' || args[1] !== 'shot' || args[2] !== ${JSON.stringify(explicitKey)}) {
  console.log(JSON.stringify({ok:false,error:{code:'plugin_not_found',message:args[2]}}));
  process.exit(1);
}
const out = args[args.indexOf('--out') + 1];
fs.writeFileSync(out, Buffer.from(${JSON.stringify(png.toString('base64'))}, 'base64'));
console.log(JSON.stringify({ok:true,result:{path:out}}));
`, { mode: 0o755 })
  process.env.ORCA_CLI_COMMAND = orca
  process.env.ORCA_GIF_PROOF_FFMPEG = path.join(root, 'missing-ffmpeg')
  process.env.ORCA_GIF_PROOF_PLUGIN_KEY = inheritedKey
  const session = await store.start({ auto: true, source: 'window', intervalMs: 100, maxFrames: 1, maxSeconds: 2 })
  assert.equal(process.env.ORCA_GIF_PROOF_PLUGIN_KEY, inheritedKey, 'child overrides must not mutate the parent environment')
  const sessionFile = path.join(store.dir, session.id, 'session.json')
  let recorded: Session = session
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    recorded = JSON.parse(await readFile(sessionFile, 'utf8')) as Session
    if (recorded.recorderStopped) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  const captured = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as string[])
  assert.ok(captured.length > 0)
  assert.ok(captured.every(args => args[2] === explicitKey), JSON.stringify(captured))
  assert.equal(recorded.frames.length, 1, JSON.stringify(recorded.recorderStopped))
  assert.equal(recorded.frames[0].source, 'window')
  assert.equal(recorded.frames[0].auto, true)
  assert.deepEqual(await readFile(path.join(store.dir, session.id, recorded.frames[0].file)), png)
})

test('invalid override fails before invoking a capture command', async () => {
  await assert.rejects(resolvePluginKey('/not-read', { ORCA_GIF_PROOF_PLUGIN_KEY: 'owner/repo' }), /qualified plugin key/)
})

test('a checkout CLI can target a separately installed fork, and the explicit option takes precedence', async (t) => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const previous = process.env.ORCA_GIF_PROOF_PLUGIN_KEY
  process.env.ORCA_GIF_PROOF_PLUGIN_KEY = 'fork-owner.agent-gif-proof'
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_GIF_PROOF_PLUGIN_KEY
    else process.env.ORCA_GIF_PROOF_PLUGIN_KEY = previous
  })
  for (const pluginKey of [undefined, 'another-owner.agent-gif-proof']) {
    const fake = fakeRun()
    const store = createProofStore({ root, run: fake.run, orcaBin: 'orca', ffmpegBin: 'ffmpeg', pluginKey })
    await store.start({ force: true })
    await store.snap({ source: 'window', caption: false })
    assert.equal(fake.of('orca').find(call => call.args[1] === 'shot')?.args[2], pluginKey ?? 'fork-owner.agent-gif-proof')
  }
})

for (const fixture of [
  { name: 'development checkout', folder: 'checkout', expected: 'local.agent-gif-proof' },
  { name: 'legacy development publisher', folder: 'legacy', publisher: 'custom-owner', expected: 'custom-owner.agent-gif-proof' },
  { name: 'public Git installation', folder: `plugins/matercomus.agent-gif-proof/${hash}`, expected: 'matercomus.agent-gif-proof' },
  { name: 'catalog installation ignores declared publisher', folder: `plugins/matercomus.agent-gif-proof/${hash}`, publisher: 'wrong-owner', expected: 'matercomus.agent-gif-proof' },
  { name: 'fork installation', folder: `plugins/fork-owner.agent-gif-proof/${hash}`, expected: 'fork-owner.agent-gif-proof' },
  { name: 'unrelated installation-shaped checkout', folder: `plugins/fork-owner.other-plugin/${hash}`, expected: 'local.agent-gif-proof' },
]) {
  test(`window capture uses its own identity: ${fixture.name}`, async (t) => {
    const { root, cleanup } = await tempRoot()
    t.after(cleanup)
    const pluginDir = path.join(root, fixture.folder)
    await mkdir(pluginDir, { recursive: true })
    await writeFile(path.join(root, 'package.json'), '{"type":"module"}')
    await writeFile(path.join(pluginDir, 'orca-plugin.json'), JSON.stringify({
      id: 'agent-gif-proof', ...(fixture.publisher ? { publisher: fixture.publisher } : {}),
    }))
    await cp(core, path.join(pluginDir, 'src/core'), { recursive: true, filter: source => !source.endsWith('.test.ts') })
    const { createProofStore } = await import(pathToFileURL(path.join(pluginDir, 'src/core/proof-store.ts')).href)
    const fake = fakeRun({ override: call => {
      if (call.args[0] === 'plugin' && call.args[1] === 'shot' && call.args[2] !== fixture.expected) {
        return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'plugin_not_found', message: call.args[2] } }), stderr: '' }
      }
    } })
    const store = createProofStore({ root, run: fake.run, orcaBin: 'orca', ffmpegBin: 'ffmpeg' })
    await store.start()
    const snap = await store.snap({ source: 'window', caption: false })
    assert.equal(snap.frame.source, 'window')
    assert.equal(fake.of('orca').find(call => call.args[1] === 'shot')?.args[2], fixture.expected)
  })
}
