import assert from 'node:assert/strict'
import { cp, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fakeRun, tempRoot } from './test-helpers.ts'
import { createProofStore } from './proof-store.ts'
import { resolvePluginKey } from './plugin-identity.ts'

const core = fileURLToPath(new URL('./', import.meta.url))
const hash = 'a'.repeat(64)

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
