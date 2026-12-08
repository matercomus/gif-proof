import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.ts'
import { defaultOrcaBin } from './runtime.ts'
import { fakeRun, tempRoot } from './test-helpers.ts'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../../bin/gif-proof', import.meta.url))
const legacyBin = fileURLToPath(new URL('../../bin/orca-gif-proof', import.meta.url))

test('Orca discovery preserves explicit commands and avoids the Linux screen reader', () => {
  assert.equal(defaultOrcaBin({}, 'linux'), 'orca-ide')
  assert.equal(defaultOrcaBin({ ORCA_TERMINAL_HANDLE: 'terminal' }, 'linux'), 'orca')
  assert.equal(defaultOrcaBin({ ORCA_DEV_REPO_ROOT: '/dev' }, 'linux'), 'orca-dev')
  assert.equal(defaultOrcaBin({ ORCA_CLI_COMMAND: '/custom/orca' }, 'linux'), '/custom/orca')
  assert.equal(defaultOrcaBin({}, 'darwin'), 'orca')
  assert.equal(defaultOrcaBin({}, 'win32'), 'orca')
})

test('standalone Linux doctor never calls bare orca', { skip: process.platform !== 'linux' }, async (t) => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const f = fakeRun()
  const code = await main(['doctor', '--json'], {
    cwd: root, env: {}, run: f.run, stdout: () => {}, stderr: () => {},
  })
  assert.equal(code, 0)
  assert.equal(f.of('orca').length, 0)
  assert.deepEqual(f.of('orca-ide').map(c => c.args), [['status', '--json']])
})

test('the executable shim runs with Node from another cwd and through a symlink', async (t) => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  // An unrelated package scope must not change the linked CLI's module format.
  await writeFile(path.join(root, 'package.json'), '{"type":"commonjs"}')
  assert.match((await exec(process.execPath, [bin, '--version'], { cwd: root })).stdout, /^\d+\.\d+\.\d+/)
  if (process.platform !== 'win32') {
    const linked = path.join(root, 'proof with spaces')
    await symlink(bin, linked)
    assert.match((await exec(linked, ['--help'], { cwd: root })).stdout, /gif-proof start/)
  }
})

test('both package command aliases and the legacy executable share the neutral CLI', async (t) => {
  const { root, cleanup } = await tempRoot()
  t.after(cleanup)
  const pkg = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.name, 'gif-proof')
  assert.deepEqual(pkg.bin, { 'gif-proof': 'bin/gif-proof', 'orca-gif-proof': 'bin/gif-proof' })
  const primary = await exec(process.execPath, [bin, '--help'], { cwd: root })
  const legacy = await exec(process.execPath, [legacyBin, '--help'], { cwd: root })
  assert.equal(primary.stdout, legacy.stdout)
  assert.match(primary.stdout, /gif-proof start --url/)
  assert.equal(primary.stderr + legacy.stderr, '')
  for (const executable of [bin, legacyBin]) {
    await assert.rejects(exec(process.execPath, [executable, 'unknown', '--json'], { cwd: root }), (error: unknown) => {
      assert.ok(error instanceof Error && 'code' in error && 'stdout' in error && 'stderr' in error)
      assert.equal(error.code, 2)
      assert.equal(error.stderr, '')
      assert.equal(JSON.parse(String(error.stdout)).error.code, 'usage')
      return true
    })
  }
})
