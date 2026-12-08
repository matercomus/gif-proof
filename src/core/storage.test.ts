import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { main } from '../cli.ts'
import { createProofStore, proofMarkdown } from './proof-store.ts'
import { isInternalProofPath } from './proof-paths.ts'
import { resolveProofDir } from './storage.ts'
import { fakeRun, pngBytes, tempRoot } from './test-helpers.ts'

test('new projects use neutral storage even when an unrelated .orca directory exists', async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  assert.equal(resolveProofDir(root), path.join(root, '.gif-proofs'))
  await mkdir(path.join(root, '.orca'))
  assert.equal(resolveProofDir(root), path.join(root, '.gif-proofs'))
  assert.deepEqual(await readdir(root), ['.orca'], 'resolution has no write or migration side effects')
})

for (const legacy of [false, true]) {
  test(`${legacy ? 'legacy' : 'neutral'} store retains active sessions, history, old sidecars and exported-copy deletion`, async t => {
    const { root, cleanup } = await tempRoot()
    t.after(cleanup)
    const folder = legacy ? '.orca/gif-proofs' : '.gif-proofs'
    if (legacy) {
      await mkdir(path.join(root, folder), { recursive: true })
      // When both exist, old users' history wins; the other directory is untouched.
      await mkdir(path.join(root, '.gif-proofs'))
      await writeFile(path.join(root, '.gif-proofs/keep.txt'), 'preserve me')
    }
    const f = fakeRun()
    const make = () => createProofStore({ root, run: f.run, orcaBin: 'orca', ffmpegBin: 'ffmpeg' })
    const store = make()
    assert.equal(store.dir, path.join(root, folder))
    const active = await store.start()
    assert.equal((await make().active())?.id, active.id, 'CLI and another worker share active state')
    await assert.rejects(make().start(), { code: 'session_active' })
    await writeFile(path.join(root, 'input.png'), pngBytes(128, 80))
    await store.snap({ file: path.join(root, 'input.png') })
    const proof = await store.finish({ out: 'retained' })
    assert.equal(proof.embedPath, `${folder}/retained.gif`)
    assert.match(proofMarkdown(proof), new RegExp(folder.replaceAll('.', '\\.') + '/retained.gif'))
    const sidecar = path.join(store.dir, 'retained.json')
    const old = JSON.parse(await readFile(sidecar, 'utf8'))
    for (const field of ['embedPath', 'copy', 'durationMs', 'video']) delete old[field]
    await writeFile(sidecar, JSON.stringify(old))
    const listed = await make().list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].embedPath, `${folder}/retained.gif`, 'older metadata falls back to the actual storage path')
    assert.equal(listed[0].durationMs, 0)
    assert.equal(listed[0].video, null)

    await store.start()
    await store.snap({ file: path.join(root, 'input.png') })
    await store.finish({ out: 'docs/export.gif' })
    const exportedSidecar = path.join(store.dir, 'export.json')
    const exported = JSON.parse(await readFile(exportedSidecar, 'utf8'))
    delete exported.embedPath
    await writeFile(exportedSidecar, JSON.stringify(exported))
    assert.equal((await make().list()).find(p => p.id === 'export')?.embedPath, 'docs/export.gif')
    await make().remove('export')
    await assert.rejects(stat(path.join(root, 'docs/export.gif')), { code: 'ENOENT' })
    assert.equal((await make().list()).length, 1)
    assert.ok((await stat(proof.path)).isFile(), 'other history survives copy deletion')
    if (legacy) assert.equal(await readFile(path.join(root, '.gif-proofs/keep.txt'), 'utf8'), 'preserve me')
  })
}

test('panel storage-path detection covers both layouts and keeps actual exports separate', () => {
  for (const internal of ['.gif-proofs/a.gif', '.orca/gif-proofs/a.gif', './.gif-proofs/a.gif', '.orca\\gif-proofs\\a.gif']) {
    assert.equal(isInternalProofPath(internal), true, internal)
  }
  for (const exported of ['docs/a.gif', '.gif-proofs-copy/a.gif', '.orca/gif-proofs-copy/a.gif']) {
    assert.equal(isInternalProofPath(exported), false, exported)
  }
})

test('active recordings survive the other layout appearing and detached recorders select their session', async t => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const f = fakeRun()
  const neutral = createProofStore({ root, run: f.run })
  const session = await neutral.start()
  const legacyDir = path.join(root, '.orca/gif-proofs')
  await mkdir(legacyDir, { recursive: true })
  assert.equal(resolveProofDir(root), neutral.dir, 'an empty legacy folder cannot steal an active neutral recording')
  assert.equal((await createProofStore({ root }).active())?.id, session.id)
  await mkdir(path.join(legacyDir, 'legacy-session'))
  await writeFile(path.join(legacyDir, 'legacy-session/session.json'), JSON.stringify({ ...session, id: 'legacy-session' }))
  await writeFile(path.join(legacyDir, 'active.json'), JSON.stringify({ sessionId: 'legacy-session' }))
  assert.equal(resolveProofDir(root), legacyDir, 'both active: deterministic legacy precedence')
  assert.equal(resolveProofDir(root, session.id), neutral.dir, 'detached recorder remains session-bound')
  const code = await main(['record', '--root', root, '--session', session.id, '--json'], {
    cwd: root, env: {}, run: f.run, stdout: () => {}, stderr: () => {},
    recordOptions: { signal: AbortSignal.abort() },
  })
  assert.equal(code, 0, 'the record CLI locates the neutral session despite legacy precedence')
  await createProofStore({ root }).cancel()
  assert.equal(resolveProofDir(root), neutral.dir, 'the remaining active neutral session wins')
  await neutral.cancel()
  assert.equal(resolveProofDir(root), legacyDir, 'without active recordings, existing legacy history wins')
})
