import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

import { installSkill, uninstallSkill } from './skill-install.ts'

const frontmatter = '---\nname: gif-proof\n---\n'
const originalMarkdown = frontmatter
  + '<!-- cli-path -->Run the CLI as `gif-proof`.\n\n# GIF proof\n'
const asset = Buffer.from([0, 127, 255])

async function fixture(t: TestContext) {
  const temporary = await mkdtemp(join(tmpdir(), 'gif-proof-install-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const root = join(temporary, 'worktree')
  const home = join(temporary, 'home')
  const pluginDir = join(temporary, 'plugin with spaces $&')
  const source = join(pluginDir, 'skills', 'gif-proof')
  await Promise.all([
    mkdir(root),
    mkdir(home),
    mkdir(join(source, 'assets'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(source, 'SKILL.md'), originalMarkdown),
    writeFile(join(source, 'assets', 'sample.bin'), asset),
  ])

  const cliPath = join(pluginDir, 'bin', 'gif-proof')
  const instruction = "Run the CLI as `node '" + cliPath + "'"
    + '`; the examples below shorten it to `gif-proof`.'
  return { root, home, pluginDir, source, instruction }
}

function targets(base: string) {
  return ['.agents', '.claude'].map((directory) => join(base, directory, 'skills', 'gif-proof'))
}

test('installs both worktree copies with a rewritten marker and is idempotent', async (t) => {
  const { root, home, pluginDir, source, instruction } = await fixture(t)
  const opts = {
    scope: 'worktree' as const,
    root: relative(process.cwd(), root),
    home,
    pluginDir: relative(process.cwd(), pluginDir),
  }
  const expectedFiles = targets(root).flatMap((target) => [
    join(target, 'SKILL.md'),
    join(target, 'assets', 'sample.bin'),
  ]).sort()

  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await installSkill(opts), { written: expectedFiles })
    for (const target of targets(root)) {
      assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), frontmatter + instruction + '\n\n# GIF proof\n')
      assert.deepEqual(await readFile(join(target, 'assets', 'sample.bin')), asset)
    }
  }
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), originalMarkdown)
  for (const target of targets(home)) {
    await assert.rejects(readFile(join(target, 'SKILL.md')), { code: 'ENOENT' })
  }
})

test('installs both user copies and inserts a missing marker instruction after frontmatter', async (t) => {
  const { root, home, pluginDir, source, instruction } = await fixture(t)
  const windowsFrontmatter = frontmatter.replaceAll('\n', '\r\n')
  await writeFile(join(source, 'SKILL.md'), windowsFrontmatter + '\r\n# GIF proof\r\n')

  const result = await installSkill({ scope: 'user', root, pluginDir, home })

  assert.deepEqual(result.written, targets(home).flatMap((target) => [
    join(target, 'SKILL.md'),
    join(target, 'assets', 'sample.bin'),
  ]).sort())
  for (const target of targets(home)) {
    assert.equal(
      await readFile(join(target, 'SKILL.md'), 'utf8'),
      windowsFrontmatter + instruction + '\r\n\r\n# GIF proof\r\n',
    )
  }
  for (const target of targets(root)) {
    await assert.rejects(readFile(join(target, 'SKILL.md')), { code: 'ENOENT' })
  }
})

test('uninstalls only the selected skill folders and tolerates missing folders', async (t) => {
  const { root, home, pluginDir } = await fixture(t)
  const worktreeOpts = { scope: 'worktree' as const, root, pluginDir, home }
  const userOpts = { ...worktreeOpts, scope: 'user' as const }
  await installSkill(worktreeOpts)
  await installSkill(userOpts)
  const sibling = join(root, '.agents', 'skills', 'other-skill')
  await mkdir(sibling)
  await writeFile(join(sibling, 'SKILL.md'), 'Keep this file')

  assert.deepEqual(await uninstallSkill(worktreeOpts), { removed: targets(root) })
  assert.deepEqual(await uninstallSkill(worktreeOpts), { removed: [] })
  assert.equal(await readFile(join(sibling, 'SKILL.md'), 'utf8'), 'Keep this file')
  for (const target of targets(home)) {
    await readFile(join(target, 'SKILL.md'))
  }

  const [present, missing] = targets(home)
  await rm(missing, { recursive: true })
  assert.deepEqual(await uninstallSkill(userOpts), { removed: [present] })
  for (const target of [...targets(root), ...targets(home)]) {
    await assert.rejects(readFile(join(target, 'SKILL.md')), { code: 'ENOENT' })
  }
})

test('reports a missing source folder and a missing source SKILL.md', async (t) => {
  const { root, home, pluginDir, source } = await fixture(t)
  const opts = { scope: 'worktree' as const, root, pluginDir, home }
  await rm(join(source, 'SKILL.md'))
  await assert.rejects(installSkill(opts), /source is missing SKILL\.md/)
  await rm(source, { recursive: true })
  await assert.rejects(installSkill(opts), /source folder is missing/)
  for (const target of targets(root)) {
    await assert.rejects(readFile(resolve(target, 'assets', 'sample.bin')), { code: 'ENOENT' })
  }
})

test('the installed command handles spaces, apostrophes and shell metacharacters', { skip: process.platform === 'win32' }, async (t) => {
  const { root, home, source } = await fixture(t)
  const pluginDir = join(root, "plugin's $cash & tools")
  await mkdir(join(pluginDir, 'bin'), { recursive: true })
  await mkdir(join(pluginDir, 'skills', 'gif-proof'), { recursive: true })
  await writeFile(join(pluginDir, 'skills', 'gif-proof', 'SKILL.md'), originalMarkdown)
  await writeFile(join(pluginDir, 'bin', 'gif-proof'), 'console.log("portable command")')
  await installSkill({ root, home, pluginDir, scope: 'worktree' })
  const markdown = await readFile(join(targets(root)[0], 'SKILL.md'), 'utf8')
  const command = /Run the CLI as `([^`]+)`/.exec(markdown)?.[1]
  assert.ok(command)
  const result = await promisify(execFile)('/bin/sh', ['-c', command], { cwd: source })
  assert.equal(result.stdout.trim(), 'portable command')
})

test('the installed real skill invokes the neutral CLI from outside the package', { skip: process.platform === 'win32' }, async (t) => {
  const { root, home } = await fixture(t)
  const pluginDir = fileURLToPath(new URL('../../', import.meta.url))
  await installSkill({ root, home, pluginDir, scope: 'worktree' })
  for (const target of targets(root)) {
    const markdown = await readFile(join(target, 'SKILL.md'), 'utf8')
    const command = /Run the CLI as `([^`]+)`/.exec(markdown)?.[1]
    assert.ok(command)
    assert.match(command, /bin\/gif-proof/)
    const result = await promisify(execFile)('/bin/sh', ['-c', command + ' status --json'], { cwd: home })
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, result: null })
    assert.equal(result.stderr, '')
  }
})
