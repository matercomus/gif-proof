// Which browser profile a recording may use. A recording never shares the person's own
// browser profile: signing a test account in there signs the person out of the same site.
//
// The smooth recorder launches its own Chrome with a fresh temporary profile (deleted when
// the recorder exits) or a named profile under gif-proof's state folder. Orca stills record
// an Orca tab, which must use an isolated Orca profile rather than Orca's Default one,
// because Orca's Default profile is the one the person browses with (often imported from
// their Chrome).

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Run } from './types.ts'

export const ALLOW_DEFAULT_FLAG = '--allow-default-profile'

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TEMP_PREFIX = 'gif-proof-profile-'

type Env = Record<string, string | undefined>

/** gif-proof's own state folder: GIF_PROOF_STATE_DIR, else the platform's per-user state folder. */
export function stateDir(env: Env = process.env, platform = process.platform, home = os.homedir()): string {
  if (env.GIF_PROOF_STATE_DIR) return path.resolve(env.GIF_PROOF_STATE_DIR)
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'gif-proof')
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'gif-proof')
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'gif-proof')
}

/**
 * The user-data folders Chrome, Chromium and their relatives use when started without
 * `--user-data-dir`: the person's own browser profiles. Every profile inside one (Default,
 * "Profile 1" and named ones) belongs to the person.
 */
export function systemProfileDirs(env: Env = process.env, platform = process.platform, home = os.homedir()): string[] {
  if (platform === 'darwin') {
    const as = path.join(home, 'Library', 'Application Support')
    return ['Google/Chrome', 'Google/Chrome Beta', 'Google/Chrome Canary', 'Google/Chrome Dev', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge', 'Vivaldi', 'Arc/User Data'].map((d) => path.join(as, d))
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return ['Google/Chrome/User Data', 'Google/Chrome Beta/User Data', 'Google/Chrome SxS/User Data', 'Chromium/User Data', 'BraveSoftware/Brave-Browser/User Data', 'Microsoft/Edge/User Data', 'Vivaldi/User Data'].map((d) => path.join(local, d))
  }
  const config = env.XDG_CONFIG_HOME || path.join(home, '.config')
  const out = ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'chromium-browser', 'BraveSoftware/Brave-Browser', 'microsoft-edge', 'vivaldi'].map((d) => path.join(config, d))
  if (env.CHROME_CONFIG_HOME) out.push(path.resolve(env.CHROME_CONFIG_HOME))
  out.push(
    path.join(home, 'snap', 'chromium', 'common', 'chromium'),
    path.join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome'),
    path.join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium'),
  )
  return out
}

/** Whether `dir` is, or lies inside, one of the person's own browser user-data folders. */
export function isSystemProfile(dir: string, env: Env = process.env, platform = process.platform, home = os.homedir()): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p)
    return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r
  }
  const d = norm(dir)
  return systemProfileDirs(env, platform, home).some((s) => {
    const base = norm(s)
    return d === base || d.startsWith(base + path.sep)
  })
}

export class ProfileRefused extends Error {
  hint: string
  constructor(message: string, hint: string) {
    super(message)
    this.name = 'ProfileRefused'
    this.hint = hint
  }
}

/**
 * The folder for a named persistent profile, for sign-ins that must survive between
 * recordings. Throws ProfileRefused for a bad name, or when the state folder resolves into
 * the person's own browser profiles and `allowDefault` is not set.
 */
export function namedProfileDir(name: string, opts: { env?: Env; platform?: NodeJS.Platform; home?: string; allowDefault?: boolean } = {}): string {
  if (!NAME_RE.test(name) || name === '.' || name === '..') {
    throw new ProfileRefused(`Bad profile name: ${JSON.stringify(name)}`, 'Use letters, digits, dot, dash or underscore, up to 64 characters, for example --profile buyer-check.')
  }
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const home = opts.home ?? os.homedir()
  const dir = path.join(stateDir(env, platform, home), 'profiles', name)
  if (!opts.allowDefault && isSystemProfile(dir, env, platform, home)) {
    throw new ProfileRefused(
      `Refusing to record with ${dir}: it is inside your own browser's profile folder, and a recording there can sign you out.`,
      `Point GIF_PROOF_STATE_DIR somewhere else, or pass ${ALLOW_DEFAULT_FLAG} if you really mean to use your own profile.`
    )
  }
  return dir
}

/** A fresh, private temporary profile. Its name carries the session id, so the recorder's Chrome can be recognised. */
export async function makeTempProfile(sessionId: string, tmp = os.tmpdir()): Promise<string> {
  return mkdtemp(path.join(tmp, `${TEMP_PREFIX}${sessionId}-`))
}

/** Deletes a profile made by `makeTempProfile`, and nothing else. Never throws. */
export async function removeTempProfile(dir: string | null | undefined, tmp = os.tmpdir()): Promise<void> {
  if (!dir) return
  const r = path.resolve(dir)
  if (path.dirname(r) !== path.resolve(tmp) || !path.basename(r).startsWith(TEMP_PREFIX)) return
  await rm(r, { recursive: true, force: true }).catch(() => {})
}

// ------------------------------------------------------------------ Orca browser profiles

export type OrcaProfile = { id: string; scope: string; label: string }
export type OrcaTab = { browserPageId: string; profileId: string | null; profileLabel?: string | null; active?: boolean; url?: string }

type OrcaReply<T> = { ok: true; result: T } | { ok: false; reason: string }

async function orcaJson<T>(run: Run, orcaBin: string, args: string[], cwd: string): Promise<OrcaReply<T>> {
  const res = await run(orcaBin, [...args, '--json'], { cwd, timeoutMs: 15_000 })
  if (res.code === 127) return { ok: false, reason: `the orca CLI (${orcaBin}) was not found` }
  try {
    const v = JSON.parse(res.stdout) as { ok?: boolean; result?: T; error?: { code?: string; message?: string } }
    if (v.ok && v.result) return { ok: true, result: v.result }
    if (v.error) return { ok: false, reason: `${v.error.code ?? 'error'}: ${v.error.message ?? 'no message'}` }
  } catch {}
  return { ok: false, reason: res.stderr.trim().split('\n').pop() || `exit code ${res.code}` }
}

/**
 * Whether an Orca profile shares the person's sign-ins. Orca's Default profile is the one the
 * person browses with; an imported profile is a copy of their own browser's cookies. Only an
 * isolated profile is the agent's own.
 */
export function isPersonalOrcaProfile(profileId: string | null | undefined, profiles: OrcaProfile[] | null): boolean {
  if (!profileId || profileId === 'default') return true
  const p = profiles?.find((x) => x.id === profileId)
  if (!p) return false
  return p.scope !== 'isolated'
}

export async function listOrcaProfiles(run: Run, orcaBin: string, cwd: string): Promise<OrcaProfile[] | null> {
  const r = await orcaJson<{ profiles?: OrcaProfile[] }>(run, orcaBin, ['tab', 'profile', 'list'], cwd)
  return r.ok && Array.isArray(r.result.profiles) ? r.result.profiles : null
}

/** The worktree's active Orca tab, or null when there is none or Orca does not answer. */
export async function activeOrcaTab(run: Run, orcaBin: string, root: string): Promise<OrcaTab | null> {
  const r = await orcaJson<{ tabs?: OrcaTab[] }>(run, orcaBin, ['tab', 'list', '--worktree', `path:${root}`], root)
  if (!r.ok || !Array.isArray(r.result.tabs)) return null
  return r.result.tabs.find((t) => t.active) ?? null
}

/**
 * Throws ProfileRefused when the worktree's active Orca tab, the one a browser still records,
 * uses the Default or an imported profile. Passes when there is no tab or Orca does not
 * answer: then nothing of the person's browser can be recorded.
 */
export async function assertIsolatedOrcaTab(run: Run, orcaBin: string, root: string): Promise<void> {
  const tab = await activeOrcaTab(run, orcaBin, root)
  if (!tab) return
  const profiles = tab.profileId && tab.profileId !== 'default' ? await listOrcaProfiles(run, orcaBin, root) : null
  if (!isPersonalOrcaProfile(tab.profileId, profiles)) return
  const name = tab.profileLabel || tab.profileId || 'default'
  throw new ProfileRefused(
    `Refusing to record the Orca tab ${tab.browserPageId}: it uses the "${name}" browser profile, which holds your own sign-ins. Signing a test account in there signs you out.`,
    `Record in a fresh isolated Orca profile with \`start --steps --orca-profile new --url <page>\`, move the tab with \`orca tab profile set\` to an isolated profile, or pass ${ALLOW_DEFAULT_FLAG} if the tab must stay where it is.`
  )
}

export type OpenedOrcaTab = { pageId: string; profileId: string; ownsProfile: boolean }

/**
 * Opens `url` in a new Orca tab for the recording. `profile` is `new` for a fresh isolated
 * profile that gif-proof deletes at the end, or the id of an existing isolated profile, kept.
 */
export async function openOrcaTab(run: Run, orcaBin: string, root: string, o: { profile: string; url: string | null; label: string; allowDefault?: boolean }): Promise<OpenedOrcaTab> {
  let profileId: string
  let ownsProfile = false
  if (o.profile === 'new') {
    const r = await orcaJson<{ profile?: { id?: string } }>(run, orcaBin, ['tab', 'profile', 'create', '--label', o.label, '--scope', 'isolated'], root)
    if (!r.ok || !r.result.profile?.id) throw new Error(`Could not create an Orca browser profile: ${r.ok ? 'no id in the answer' : r.reason}`)
    profileId = r.result.profile.id
    ownsProfile = true
  } else {
    profileId = o.profile
    const profiles = await listOrcaProfiles(run, orcaBin, root)
    if (profiles && profileId !== 'default' && !profiles.some((p) => p.id === profileId)) {
      throw new ProfileRefused(`No Orca browser profile ${profileId}`, 'List them with `orca tab profile list --json`, or pass --orca-profile new.')
    }
    if (!o.allowDefault && isPersonalOrcaProfile(profileId, profiles)) {
      throw new ProfileRefused(
        `Refusing Orca profile ${profileId}: it is Orca's Default profile or one imported from your browser, and holds your own sign-ins.`,
        `Pass --orca-profile new for a fresh isolated profile, create one with \`orca tab profile create --label <name>\`, or pass ${ALLOW_DEFAULT_FLAG}.`
      )
    }
  }
  const t = await orcaJson<{ browserPageId?: string }>(run, orcaBin, ['tab', 'create', '--url', o.url ?? 'about:blank', '--profile', profileId, '--worktree', `path:${root}`], root)
  if (!t.ok || !t.result.browserPageId) {
    if (ownsProfile) await orcaJson(run, orcaBin, ['tab', 'profile', 'delete', '--profile', profileId], root)
    throw new Error(`Could not open an Orca tab: ${t.ok ? 'no page id in the answer' : t.reason}`)
  }
  return { pageId: t.result.browserPageId, profileId, ownsProfile }
}

/** Closes the recording's tab and deletes its profile when gif-proof made it. Never throws. */
export async function closeOrcaTab(run: Run, orcaBin: string, root: string, tab: OpenedOrcaTab | null | undefined): Promise<void> {
  if (!tab) return
  await orcaJson(run, orcaBin, ['tab', 'close', '--page', tab.pageId], root).catch(() => null)
  if (tab.ownsProfile) await orcaJson(run, orcaBin, ['tab', 'profile', 'delete', '--profile', tab.profileId], root).catch(() => null)
}
