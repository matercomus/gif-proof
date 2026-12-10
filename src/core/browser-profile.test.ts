import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  isPersonalOrcaProfile,
  isSystemProfile,
  makeTempProfile,
  namedProfileDir,
  ProfileRefused,
  removeTempProfile,
  stateDir,
} from './browser-profile.ts'
import { createProofStore, ProofError, realRun } from './proof-store.ts'
import { smoothRecord } from './smooth.ts'
import { fakeRun, pngBytes, tempRoot } from './test-helpers.ts'
import type { RunResult } from './types.ts'

const HOME = '/home/owner'
const okJson = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result }), stderr: '' })

test("the person's own Chrome and Chromium folders, and every profile in them, count as theirs", () => {
  const env = {}
  for (const d of ['.config/google-chrome', '.config/google-chrome/Default', '.config/chromium/Lux3', '.config/chromium/Profile 1', 'snap/chromium/common/chromium/Default']) {
    assert.ok(isSystemProfile(path.join(HOME, d), env, 'linux', HOME), d)
  }
  for (const d of ['.local/state/gif-proof/profiles/buyer', '.config/google-chrome-agent', '.cache/ms-playwright']) {
    assert.ok(!isSystemProfile(path.join(HOME, d), env, 'linux', HOME), d)
  }
  assert.ok(isSystemProfile('/x/config/chromium/Default', { XDG_CONFIG_HOME: '/x/config' }, 'linux', HOME))
  assert.ok(isSystemProfile('/Users/o/Library/Application Support/Google/Chrome/Profile 2', {}, 'darwin', '/Users/o'))
})

test("named profiles live in gif-proof's state folder; bad names and the person's folders are refused", () => {
  assert.equal(stateDir({}, 'linux', HOME), path.join(HOME, '.local/state/gif-proof'))
  assert.equal(stateDir({ XDG_STATE_HOME: '/s' }, 'linux', HOME), '/s/gif-proof')
  assert.equal(stateDir({ GIF_PROOF_STATE_DIR: '/g' }, 'linux', HOME), '/g')
  assert.equal(namedProfileDir('buyer-check', { env: {}, platform: 'linux', home: HOME }), path.join(HOME, '.local/state/gif-proof/profiles/buyer-check'))
  for (const bad of ['', '..', '../x', 'a/b', '-x', 'x'.repeat(65)]) {
    assert.throws(() => namedProfileDir(bad, { env: {}, platform: 'linux', home: HOME }), ProfileRefused, bad)
  }
  const inChrome = { GIF_PROOF_STATE_DIR: path.join(HOME, '.config/chromium') }
  assert.throws(() => namedProfileDir('x', { env: inChrome, platform: 'linux', home: HOME }), (e: ProfileRefused) => /own browser's profile folder/.test(e.message) && /--allow-default-profile/.test(e.hint))
  assert.equal(namedProfileDir('x', { env: inChrome, platform: 'linux', home: HOME, allowDefault: true }), path.join(HOME, '.config/chromium/profiles/x'))
})

test('temporary profiles are private, named for the session, and only they are ever removed', async () => {
  const dir = await makeTempProfile('20261210-000000-abcdef')
  assert.equal(path.dirname(dir), path.resolve(tmpdir()))
  assert.match(path.basename(dir), /^gif-proof-profile-20261210-000000-abcdef-/)
  await removeTempProfile(dir)
  assert.ok(!existsSync(dir))
  const { root, cleanup } = await tempRoot()
  try {
    await removeTempProfile(root)
    assert.ok(existsSync(root), 'a folder gif-proof did not make is left alone')
  } finally {
    await cleanup()
  }
})

test("Orca's Default and imported profiles are personal; isolated ones are the agent's", () => {
  const profiles = [
    { id: 'default', scope: 'default', label: 'Default' },
    { id: 'imp', scope: 'imported', label: 'From Chrome' },
    { id: 'iso', scope: 'isolated', label: 'Buyer' },
  ]
  assert.ok(isPersonalOrcaProfile('default', profiles))
  assert.ok(isPersonalOrcaProfile(null, profiles))
  assert.ok(isPersonalOrcaProfile('imp', profiles))
  assert.ok(!isPersonalOrcaProfile('iso', profiles))
})

type FakeOrca = {
  /** The active tab's profile; undefined for no tab. */
  active: string | null | undefined
  /** Profiles of tabs gif-proof opened, by page id; tests may move them. */
  pages: Map<string, string>
  /** Orca commands that answer an error instead, as `tab list` or `tab profile list`. */
  failing: Set<string>
}

/** A fake Orca whose tabs and profiles a test can change mid-recording. */
function fakeOrca(active: string | null | undefined) {
  const state: FakeOrca = { active, pages: new Map(), failing: new Set() }
  const profiles = [
    { id: 'default', scope: 'default', label: 'Default' },
    { id: 'imp', scope: 'imported', label: 'From Chrome' },
    { id: 'iso', scope: 'isolated', label: 'Buyer' },
  ]
  const err = (code: string): RunResult => ({ code: 1, stdout: JSON.stringify({ id: 'x', ok: false, error: { code, message: code } }), stderr: '' })
  const f = fakeRun({
    override: async (c) => {
      if (c.cmd !== 'orca') return undefined
      const [a, b, sub] = c.args
      const name = [a, b, b === 'profile' ? sub : ''].filter(Boolean).join(' ')
      if (state.failing.has(name)) return err('runtime_unavailable')
      if (a === 'tab' && b === 'list') return okJson({ tabs: state.active === undefined ? [] : [{ browserPageId: 'page-1', profileId: state.active, profileLabel: profiles.find((p) => p.id === state.active)?.label ?? null, active: true }] })
      if (a === 'tab' && b === 'profile' && sub === 'list') return okJson({ profiles })
      if (a === 'tab' && b === 'profile' && sub === 'show') {
        const page = c.args[c.args.indexOf('--page') + 1]
        return state.pages.has(page) ? okJson({ profileId: state.pages.get(page) }) : err('browser_tab_not_found')
      }
      if (a === 'tab' && b === 'profile' && sub === 'create') {
        profiles.push({ id: 'fresh', scope: 'isolated', label: c.args[c.args.indexOf('--label') + 1] })
        return okJson({ profile: { id: 'fresh', scope: 'isolated' } })
      }
      if (a === 'tab' && b === 'profile' && sub === 'delete') return okJson({ deleted: true })
      if (a === 'tab' && b === 'create') {
        state.pages.set('own-page', c.args[c.args.indexOf('--profile') + 1])
        return okJson({ browserPageId: 'own-page' })
      }
      if (a === 'tab' && b === 'close') return okJson({ closed: true })
      if (a === 'screenshot') {
        const file = path.join(tmpdir(), `fake-profile-shot-${process.pid}-${Math.random().toString(16).slice(2)}.png`)
        await writeFile(file, pngBytes(800, 600))
        return okJson({ path: file })
      }
      return undefined
    },
  })
  return { ...f, state }
}

async function storeFor(f: { run: ReturnType<typeof fakeRun>['run'] }) {
  const t = await tempRoot()
  const store = createProofStore({ root: t.root, run: f.run, now: () => Date.now(), ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
  return { ...t, store }
}

const refusedPersonal = (e: ProofError) => e.code === 'invalid' && /holds your own sign-ins/.test(e.message)
const refusedUnchecked = (e: ProofError) => e.code === 'invalid' && /could not be checked/.test(e.message)

test("Orca stills refuse a tab in Orca's Default or an imported profile unless --allow-default-profile is passed", async () => {
  for (const profileId of ['default', null, 'imp']) {
    const f = fakeOrca(profileId)
    const t = await storeFor(f)
    try {
      await assert.rejects(t.store.start(), (e: ProofError) => refusedPersonal(e) && /--orca-profile new/.test(e.hint ?? ''))
      assert.equal(await t.store.active(), null, 'no session is left behind')
      const s = await t.store.start({ allowDefaultProfile: true })
      assert.equal(s.allowDefaultProfile, true)
      assert.equal((await t.store.snap({ label: 'allowed' })).frame.source, 'browser')
      assert.ok((await t.store.autoSnap()).frame, 'the recorder may record it too')
    } finally {
      await t.cleanup()
    }
  }
})

test('every capture rechecks the tab: manual snaps, recorder ticks and the pointer stop once it is in Default', async () => {
  const f = fakeOrca('iso')
  const t = await storeFor(f)
  try {
    await t.store.start()
    assert.equal((await t.store.snap({ label: 'isolated' })).frame.source, 'browser')
    assert.ok((await t.store.autoSnap()).frame)
    f.state.active = 'default'
    await assert.rejects(t.store.snap({ label: 'now default' }), refusedPersonal)
    await assert.rejects(t.store.autoSnap(), refusedPersonal)
    const session = (await t.store.active())!
    const evals = () => f.of('orca').filter((c) => c.args[0] === 'eval').length
    const before = evals()
    assert.equal(await t.store.pollPointer(session.id), 0)
    assert.equal(evals(), before, 'no script runs in a Default-profile page')
    assert.equal((await t.store.snap({ source: 'window', label: 'window is fine' })).frame.source, 'window')
  } finally {
    await t.cleanup()
  }
})

test('a capture targets the tab it checked, so switching to a Default tab in between records nothing of it', async () => {
  const f = fakeOrca('iso')
  const t = await storeFor(f)
  try {
    const session = await t.store.start()
    // Right after each check, the person switches to a Default-profile tab.
    const run = f.run
    const switching: typeof run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts)
      if (cmd === 'orca' && args[0] === 'tab' && args[1] === 'list') f.state.active = 'default'
      return r
    }
    const t2 = createProofStore({ root: t.root, run: switching, now: () => Date.now(), ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
    for (const go of [() => t2.snap({ label: 'checked' }), () => t2.autoSnap(), () => t2.pollPointer(session.id)]) {
      f.state.active = 'iso'
      await go()
    }
    const targeted = f.of('orca').filter((c) => c.args[0] === 'screenshot' || c.args[0] === 'eval')
    assert.equal(targeted.length, 3)
    for (const c of targeted) assert.equal(c.args[c.args.indexOf('--page') + 1], 'page-1', c.args[0])
  } finally {
    await t.cleanup()
  }
})

test('with no tab at the check, nothing of a tab opened a moment later is recorded', async () => {
  const f = fakeOrca(undefined)
  const t = await storeFor(f)
  try {
    const session = await t.store.start()
    const run = f.run
    // Right after each check finds no tab, a Default-profile tab opens.
    const opening: typeof run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts)
      if (cmd === 'orca' && args[0] === 'tab' && args[1] === 'list') f.state.active = 'default'
      return r
    }
    const t2 = createProofStore({ root: t.root, run: opening, now: () => Date.now(), ffmpegBin: 'ffmpeg', orcaBin: 'orca', gitBin: 'git' })
    f.state.active = undefined
    await assert.rejects(t2.snap({ source: 'browser', label: 'no tab' }), /browser_no_tab/)
    f.state.active = undefined
    assert.equal((await t2.snap({ label: 'falls back' })).frame.source, 'window')
    f.state.active = undefined
    assert.equal(await t2.pollPointer(session.id), 0)
    assert.equal(f.of('orca').filter((c) => c.args[0] === 'screenshot' || c.args[0] === 'eval').length, 0)
  } finally {
    await t.cleanup()
  }
})

test('a tab whose profile cannot be checked is not recorded', async () => {
  for (const failing of ['tab list', 'tab profile list']) {
    const f = fakeOrca('iso')
    const t = await storeFor(f)
    try {
      f.state.failing.add(failing)
      await t.store.start() // a session of supplied images needs no Orca
      await assert.rejects(t.store.snap({ label: 'unchecked' }), refusedUnchecked)
      await assert.rejects(t.store.autoSnap(), refusedUnchecked)
      assert.equal(f.of('orca').filter((c) => c.args[0] === 'screenshot').length, 0, failing)
    } finally {
      await t.cleanup()
    }
  }
})

test('--orca-profile new opens its own tab in a fresh isolated profile, records only it, and removes both at the end', async () => {
  const f = fakeOrca('default')
  const t = await storeFor(f)
  try {
    const s = await t.store.start({ orcaProfile: { profile: 'new', url: 'https://example.test/' } })
    assert.deepEqual(s.orcaTab, { pageId: 'own-page', profileId: 'fresh', ownsProfile: true })
    const orca = () => f.of('orca').map((c) => c.args)
    const create = orca().find((a) => a[0] === 'tab' && a[1] === 'create')!
    assert.equal(create[create.indexOf('--profile') + 1], 'fresh')
    assert.equal(create[create.indexOf('--url') + 1], 'https://example.test/')
    assert.ok(!orca().some((a) => a[0] === 'tab' && a[1] === 'list'), 'the Default-profile tab is never inspected or recorded')
    await t.store.snap({ label: 'own tab' })
    await t.store.autoSnap()
    const shots = orca().filter((a) => a[0] === 'screenshot')
    assert.equal(shots.length, 2)
    for (const shot of shots) assert.equal(shot[shot.indexOf('--page') + 1], 'own-page')
    // The pinned tab moved to Default after start: refused like any other.
    f.state.pages.set('own-page', 'default')
    await assert.rejects(t.store.snap({ label: 'moved' }), refusedPersonal)
    await assert.rejects(t.store.autoSnap(), refusedPersonal)
    await t.store.cancel()
    assert.ok(orca().some((a) => a[0] === 'tab' && a[1] === 'close' && a.includes('own-page')))
    assert.ok(orca().some((a) => a[0] === 'tab' && a[1] === 'profile' && a[2] === 'delete' && a.includes('fresh')))
  } finally {
    await t.cleanup()
  }
})

test('--orca-profile with an existing profile keeps it, and refuses Default, imported or unchecked ones', async () => {
  const f = fakeOrca(null)
  const t = await storeFor(f)
  try {
    for (const id of ['default', 'imp']) {
      await assert.rejects(t.store.start({ orcaProfile: { profile: id } }), (e: ProofError) => e.code === 'invalid' && /own sign-ins/.test(e.message))
    }
    await assert.rejects(t.store.start({ orcaProfile: { profile: 'nope' } }), /No Orca browser profile nope/)
    f.state.failing.add('tab profile list')
    await assert.rejects(t.store.start({ orcaProfile: { profile: 'iso' } }), refusedUnchecked)
    f.state.failing.clear()
    const s = await t.store.start({ orcaProfile: { profile: 'iso' } })
    assert.deepEqual(s.orcaTab, { pageId: 'own-page', profileId: 'iso', ownsProfile: false })
    await t.store.cancel()
    const args = f.of('orca').map((c) => c.args)
    assert.ok(args.some((a) => a[1] === 'close'))
    assert.ok(!args.some((a) => a[2] === 'delete'), "a profile gif-proof did not make is kept")
  } finally {
    await t.cleanup()
  }
})

test('smooth start refuses a named profile inside your own browser folder', async () => {
  const keep = process.env.GIF_PROOF_STATE_DIR
  process.env.GIF_PROOF_STATE_DIR = path.join(process.env.HOME || HOME, '.config', 'google-chrome')
  const t = await storeFor(fakeRun())
  try {
    await assert.rejects(t.store.start({ auto: true, smooth: { url: null, profile: 'x' } }), (e: ProofError) => e.code === 'invalid' && /(own browser's profile folder|Chrome or Chromium)/.test(e.message))
  } finally {
    if (keep === undefined) delete process.env.GIF_PROOF_STATE_DIR
    else process.env.GIF_PROOF_STATE_DIR = keep
    await t.cleanup()
  }
})

// A real browser: the recorder's temporary profile lives outside the project and is gone after.
const chromeBin = process.env.ORCA_GIF_PROOF_TEST_CHROME || 'google-chrome'
const noChrome = (await realRun(chromeBin, ['--version'])).code !== 0 && 'Chrome unavailable'

async function chromeWrapper(dir: string): Promise<string> {
  // Chromium refuses to sandbox as root, as in the CI container.
  if (process.getuid?.() !== 0) return chromeBin
  const w = path.join(dir, 'chrome.sh')
  await writeFile(w, `#!/bin/sh\nexec ${chromeBin} --no-sandbox "$@"\n`)
  await chmod(w, 0o755)
  return w
}

test('the smooth recorder runs Chrome in a fresh temporary profile and deletes it; a named profile is kept', { skip: noChrome }, async () => {
  const t = await tempRoot()
  try {
    const chrome = await chromeWrapper(t.root)
    const record = async (profileDir: string | null) => {
      const sdir = path.join(t.root, '.gif-proofs', `20261210-000000-${profileDir ? 'named' : 'tempor'}`)
      await mkdir(sdir, { recursive: true })
      const ctrl = new AbortController()
      let seen = ''
      await smoothRecord({
        sdir, chrome, url: null, annotations: [], maxSeconds: 30, signal: ctrl.signal, profileDir,
        ready: async (info) => {
          seen = info.profileDir
          assert.ok(existsSync(path.join(seen, 'DevToolsActivePort')), 'Chrome runs from this profile')
          ctrl.abort()
        },
        stillActive: async () => true,
      })
      return { seen, sdir }
    }
    const temp = await record(null)
    assert.equal(path.dirname(temp.seen), path.resolve(tmpdir()))
    assert.ok(!temp.seen.startsWith(t.root), 'never in the project folder')
    assert.ok(!existsSync(temp.seen), 'deleted when the recorder exits')
    const named = path.join(t.root, 'state', 'profiles', 'buyer')
    const kept = await record(named)
    assert.equal(kept.seen, named)
    assert.ok(existsSync(named), 'a named profile survives')
  } finally {
    await t.cleanup()
  }
})
