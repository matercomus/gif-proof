// The worker, with everything it touches outside Orca injected: the proof store module, the
// clipboard and the folder watcher. src/worker.ts wires the real ones; tests pass fakes.
import type { OrcaWorkerApi } from 'orca/worker'
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, statSync, watch as fsWatch, type FSWatcher } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import type { Preflight, Proof, ProofStore, ProofStoreOptions } from './core/types.ts'
import { resolveProofDir } from './core/storage.ts'
import { DEFAULT_PROOF_DIR, LEGACY_PROOF_DIR } from './core/proof-paths.ts'
import type { PanelErrorCode, PanelState, ProofCard, RecorderLimits, Unavailable, WorkspaceInfo } from './protocol.ts'

/** What src/core/proof-store.ts exports, as far as the worker uses it. */
export type StoreModule = {
  createProofStore(opts: ProofStoreOptions): ProofStore | Promise<ProofStore>
  proofMarkdown?(proof: Proof): string
}

export type Watch = (
  path: string,
  opts: { recursive: boolean },
  onChange: (eventType?: string, filename?: string | Buffer | null) => void
) => { close(): void }

export type WorkerDeps = {
  loadStore: () => Promise<StoreModule>
  /** Writes text to the system clipboard; the tool that worked, or null. */
  copyText?: (text: string) => Promise<string | null>
  /** Null disables watching (tests). */
  watch?: Watch | null
  debounceMs?: number
  now?: () => number
  /** `orca` CLI the store captures with; null: the store's default. Default: `findOrcaCli()`. */
  orcaBin?: string | null
}

/** Raw bytes per `proofs.read` answer: base64 grows it by 4/3, answers are capped at 1 MiB. */
export const CHUNK_BYTES = 512 * 1024
const PREFLIGHT_TTL_MS = 60_000
const PREFLIGHT_TTL_MISSING_MS = 5_000
/** Passed to every automatic start, so what the panel promises is what the recorder does. */
export const RECORDER_LIMITS: RecorderLimits = { maxFrames: 600, maxSeconds: 600 }
const STORE_CODES = new Set([
  'no_session',
  'session_active',
  'ffmpeg_missing',
  'capture_failed',
  'no_frames',
  'not_found',
  'invalid',
  'encode_failed'
])

/** An error the panel reads back as `<code>: <message>` (Orca turns custom codes into `action_failed`). */
export function panelError(code: PanelErrorCode, message: string): Error {
  const error = new Error(`${code}: ${message}`) as Error & { panelCode: string }
  error.panelCode = code
  return error
}

/**
 * A sentence, with the store's `hint` after it when asked. Store hints are CLI instructions
 * (`--force`, `snap --label`, `--file`): wrong for the panel and the palette, which have their
 * own controls. Only ffmpeg_missing keeps its hint, an install command.
 */
function sentence(err: unknown, withHint = false): string {
  let message = (err instanceof Error ? err.message : String(err)).replace(/^[a-z_]+: /, '').trim()
  const hint = (err as { hint?: unknown } | null)?.hint
  if (message && !/[.!?]$/.test(message)) message += '.'
  if (withHint && typeof hint === 'string' && hint && !message.includes(hint)) message += ` ${hint}`
  return message
}

/** A store error keeps its code; anything else is reported as it is. */
function toPanelError(err: unknown): Error {
  if (err instanceof Error && 'panelCode' in err) return err
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'string' && STORE_CODES.has(code)) return panelError(code as PanelErrorCode, sentence(err, code === 'ffmpeg_missing'))
  return err instanceof Error ? err : new Error(String(err))
}

function codeOf(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const e = err as { panelCode?: unknown; code?: unknown }
    if (typeof e.panelCode === 'string') return e.panelCode
    if (typeof e.code === 'string') return e.code
  }
  return null
}

const messageOf = sentence

/**
 * The `orca` CLI for captures. Orca starts workers without its CLI on PATH, so when
 * ORCA_CLI_COMMAND is unset, use the shim Orca installs in its user data folder.
 */
export function findOrcaCli(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.ORCA_CLI_COMMAND) return undefined
  const data = env.ORCA_USER_DATA_PATH
  if (!data) return undefined
  const candidates = [join(data, 'linux-orca-cli-shim', 'orca'), join(data, 'bin', 'orca'), join(data, 'bin', 'orca.cmd')]
  return candidates.find((p) => existsSync(p))
}

const realWatch: Watch = (path, opts, onChange) => {
  let watcher: FSWatcher
  try {
    watcher = fsWatch(path, { recursive: opts.recursive }, onChange)
  } catch {
    watcher = fsWatch(path, onChange)
  }
  watcher.on('error', () => watcher.close())
  return watcher
}

type Target = { ws: WorkspaceInfo; unavailable: null } | { ws: null; unavailable: Unavailable }

export function createWorker(deps: WorkerDeps) {
  const now = deps.now ?? Date.now
  const watch = deps.watch === undefined ? realWatch : deps.watch
  const debounceMs = deps.debounceMs ?? 150
  const copyText = deps.copyText ?? copyToSystemClipboard
  const orcaBin = deps.orcaBin === undefined ? findOrcaCli() : deps.orcaBin ?? undefined

  let orca: OrcaWorkerApi | null = null
  let storeModule: Promise<StoreModule> | null = null
  const stores = new Map<string, Promise<ProofStore>>()
  const preflights = new Map<string, { at: number; value: Promise<Preflight> }>()
  let changedAt = now()
  const watchers = new Map<string, { recursive: boolean; identity: string; close(): void }>()
  let watchedRoot: string | null = null
  let watchedStoreDir: string | null = null
  let postTimer: ReturnType<typeof setTimeout> | null = null
  let pendingReason = ''
  // ----- workspace resolution ---------------------------------------------------------------

  async function resolveTarget(workspaceId?: string | null): Promise<Target> {
    const host = orca!.host
    const { workspaces } = await host.call('workspace.list')
    let id = workspaceId ?? null
    if (!id) {
      const ctx = await host.call('workspace.readContext')
      id = ctx?.workspaceId ?? null
    }
    if (!id) return { ws: null, unavailable: { reason: 'none' } }
    const row = workspaces.find((w) => w.id === id)
    if (!row) {
      if (workspaceId) throw panelError('unknown_workspace', `No workspace has the id ${id}.`)
      return { ws: null, unavailable: { reason: 'none' } }
    }
    if (row.hostId !== null && row.hostId !== 'local')
      return { ws: null, unavailable: { reason: 'remote', name: row.name, hostId: row.hostId } }
    return { ws: { id: row.id, name: row.name, branch: row.branch, path: row.path }, unavailable: null }
  }

  async function requireWorkspace(workspaceId?: string | null): Promise<WorkspaceInfo> {
    const target = await resolveTarget(workspaceId)
    if (target.ws) return target.ws
    if (target.unavailable.reason === 'remote')
      throw panelError(
        'not_local',
        `${target.unavailable.name} is on another machine (${target.unavailable.hostId}); GIF proofs work only in local workspaces.`
      )
    throw panelError('no_workspace', 'No workspace is focused. Open a worktree in Orca first.')
  }

  // ----- store ------------------------------------------------------------------------------

  function loadModule(): Promise<StoreModule> {
    if (!storeModule) {
      storeModule = deps.loadStore().catch((err) => {
        storeModule = null
        throw panelError('store_unavailable', `The proof store failed to load: ${messageOf(err)}`)
      })
    }
    return storeModule
  }

  function storeFor(root: string): Promise<ProofStore> {
    const key = resolveProofDir(root)
    let store = stores.get(key)
    if (!store) {
      store = loadModule().then((mod) => {
        // The panel's buttons are pressed by the person, recording the tab they are looking at;
        // nothing signs in. The CLI, which agents drive, keeps the Default-profile refusal.
        const opts: ProofStoreOptions = { root, allowDefaultProfile: true }
        if (orcaBin) opts.orcaBin = orcaBin
        return mod.createProofStore(opts)
      })
      store.catch(() => stores.delete(key))
      stores.set(key, store)
    }
    return store
  }

  function preflightFor(root: string, store: ProofStore): Promise<Preflight> {
    const key = resolveProofDir(root)
    const cached = preflights.get(key)
    if (cached) {
      return cached.value.then((p) => {
        const ttl = p.ffmpeg.ok ? PREFLIGHT_TTL_MS : PREFLIGHT_TTL_MISSING_MS
        if (now() - cached.at < ttl) return p
        preflights.delete(key)
        return preflightFor(root, store)
      })
    }
    const value = store.preflight()
    value.catch(() => preflights.delete(key))
    preflights.set(key, { at: now(), value })
    return value
  }

  async function markdownFor(proof: Proof): Promise<string> {
    const mod = await loadModule()
    try {
      if (mod.proofMarkdown) return mod.proofMarkdown(proof)
    } catch {
      // fall through to the plain embed
    }
    const alt = proof.labels.length ? proof.labels.join(' → ') : `GIF proof ${proof.id}`
    return `![${alt}](${proof.embedPath})`
  }

  /** Older stores may omit video fields. */
  function preflightOf(p: Preflight): Preflight {
    const screencast = p.screencast ?? { ok: false, backend: null, reason: 'This proof store cannot record video.' }
    return { ...p, screencast }
  }

  async function stateOf(target: Target, fresh = false): Promise<PanelState> {
    if (!target.ws)
      return {
        workspace: null,
        unavailable: target.unavailable,
        preflight: null,
        active: null,
        proofs: [],
        changedAt,

        recorderLimits: { ...RECORDER_LIMITS }
      }
    const root = target.ws.path
    const store = await storeFor(root)
    if (fresh) preflights.delete(resolveProofDir(root))
    const [preflight, active, list] = await Promise.all([preflightFor(root, store), store.active(), store.list()])
    const proofs: ProofCard[] = await Promise.all(list.map(async (p) => ({ ...p, video: p.video ?? null, markdown: await markdownFor(p) })))
    return {
      workspace: target.ws,
      unavailable: null,
      preflight: preflightOf(preflight),
      active: active ? { ...active, video: active.video ?? null } : null,
      proofs,
      changedAt,

      recorderLimits: { ...RECORDER_LIMITS }
    }
  }

  async function findProof(ws: WorkspaceInfo, id: unknown): Promise<Proof> {
    if (typeof id !== 'string' || !id) throw panelError('invalid', 'A proof id is required.')
    const store = await storeFor(ws.path)
    const proof = (await store.list()).find((p) => p.id === id)
    if (!proof) throw panelError('not_found', `No proof named ${id} in ${ws.name}; it may have been deleted.`)
    return proof
  }

  // ----- change notifications ---------------------------------------------------------------

  function notify(reason: string): void {
    changedAt = now()
    pendingReason = reason
    if (postTimer) return
    postTimer = setTimeout(() => {
      postTimer = null
      orca?.panels.post('proofs.changed', { reason: pendingReason })
    }, debounceMs)
  }

  /** Posts now, for changes this worker made itself (the caller already has the new state). */
  function notifyNow(reason: string): void {
    changedAt = now()
    orca?.panels.post('proofs.changed', { reason })
  }

  function disarm(): void {
    for (const watcher of watchers.values()) watcher.close()
    watchers.clear()
    watchedStoreDir = null
  }

  /** Watch both stores for precedence changes, and their parents for directory replacement. */
  function arm(root: string | null): boolean {
    if (!watch) return false
    if (root !== watchedRoot) {
      disarm()
      watchedRoot = root
    }
    if (!root) return false
    const dir = resolveProofDir(root)
    let changed = watchedStoreDir !== dir
    watchedStoreDir = dir
    const neutral = join(root, DEFAULT_PROOF_DIR)
    const legacy = join(root, LEGACY_PROOF_DIR)
    const legacyParent = dirname(legacy)
    const paths = new Map<string, { recursive: boolean; identity: string }>()
    for (const path of [root, legacyParent, neutral, legacy]) {
      try {
        const info = statSync(path, { bigint: true })
        if (info.isDirectory()) paths.set(path, { recursive: path === neutral || path === legacy, identity: `${info.dev}:${info.ino}` })
      } catch {}
    }
    for (const [path, watcher] of watchers) {
      const current = paths.get(path)
      if (!current || watcher.recursive !== current.recursive || watcher.identity !== current.identity) {
        watcher.close()
        watchers.delete(path)
        changed = true
      }
    }
    for (const [path, current] of paths) {
      if (watchers.has(path)) continue
      try {
        const watcher = watch(path, { recursive: current.recursive }, (_eventType, filename) => {
          if (watchedRoot !== root) return
          // Known unrelated parent events cannot affect either store. Filter before
          // resolving active metadata or statting the watched directories; missing
          // filenames retain the conservative rescan required by fs.watch's API.
          if (filename != null) {
            const child = filename.toString().split(/[\\/]/)[0]
            if (path === root && child !== DEFAULT_PROOF_DIR && child !== relative(root, legacyParent)) return
            if (path === legacyParent && child !== relative(legacyParent, legacy)) return
          }
          const treeChanged = arm(root)
          if (path === watchedStoreDir || treeChanged) notify('files')
        })
        watchers.set(path, { ...current, close: () => watcher.close() })
        changed = true
      } catch (err) {
        orca?.log(`watch ${path} failed: ${messageOf(err)}`)
      }
    }
    return changed
  }

  async function rearm(): Promise<void> {
    try {
      const target = await resolveTarget()
      arm(target.ws?.path ?? null)
    } catch (err) {
      arm(null)
      orca?.log(`resolving the target workspace failed: ${messageOf(err)}`)
    }
  }

  // ----- commands ---------------------------------------------------------------------------

  async function runCommand(what: 'start' | 'snap' | 'finish'): Promise<string> {
    let ws: WorkspaceInfo
    try {
      ws = await requireWorkspace()
    } catch (err) {
      return `${messageOf(err)}`
    }
    try {
      const store = await storeFor(ws.path)
      let text: string
      if (what === 'start') {
        await store.start({ auto: true, ...RECORDER_LIMITS })
        text = `Recording a proof in ${ws.name}: a frame is kept whenever the picture changes; run "Export Proof GIF" to stop and save it.`
      } else if (what === 'snap') {
        const { frame, session, warnings } = await store.snap({ autoStart: true })
        const n = session.frames.length
        text = `Frame ${n} captured${frame.label ? ` (${frame.label})` : ''}.`
        if (warnings.length) text += ` ${warnings.join(' ')}`
      } else {
        const proof = await store.finish()
        text = `GIF saved: ${proof.embedPath} (${proof.frameCount} frames).`
      }
      notifyNow(`command ${what}`)
      return text
    } catch (err) {
      const code = codeOf(err)
      let text = `Could not ${what === 'snap' ? 'capture a frame' : what === 'start' ? 'start recording' : 'export the GIF'}: ${messageOf(err)}`
      if (code === 'ffmpeg_missing') {
        const hint = await storeFor(ws.path)
          .then((s) => s.preflight())
          .then((p) => p.ffmpeg.hint)
          .catch(() => null)
        if (hint && !text.includes(hint)) text += ` ${hint}`
      }
      if (!/[.!?]$/.test(text)) text += '.'
      return text
    }
  }

  // ----- activate ---------------------------------------------------------------------------

  function activate(api: OrcaWorkerApi): void {
    orca = api
    const panels = api.panels

    /** Every handler: resolves its target, and turns errors into `<code>: <message>`. */
    const guard =
      <I, O>(fn: (input: I) => Promise<O>) =>
      async (input: I): Promise<O> => {
        try {
          return await fn(input)
        } catch (err) {
          throw toPanelError(err)
        }
      }

    const wsId = (input: unknown): string | undefined => {
      const id = (input as { workspaceId?: unknown } | null | undefined)?.workspaceId
      return typeof id === 'string' && id ? id : undefined
    }

    panels.handle(
      'proofs.state',
      guard(async (input) => stateOf(await resolveTarget(wsId(input)), (input as { fresh?: unknown } | null)?.fresh === true))
    )

    panels.handle(
      'proofs.read',
      guard(async (input: { workspaceId?: string; id: string; offset: number; kind?: 'gif' | 'video' }) => {
        const ws = await requireWorkspace(wsId(input))
        const proof = await findProof(ws, input?.id)
        const kind = input?.kind === 'video' ? 'video' : 'gif'
        // The MP4 beside the GIF, for proofs recorded as true video; the GIF otherwise.
        const path = kind === 'video' ? proof.video?.path : proof.path
        const name = kind === 'video' ? `the video of ${proof.id}` : `${proof.id}.gif`
        if (!path) throw panelError('not_found', `${proof.id} has no video.`)
        const offset = Number.isInteger(input?.offset) && input.offset >= 0 ? input.offset : 0
        const size = (await stat(path)).size
        if (offset > size) throw panelError('invalid', `Offset ${offset} is past the end of ${name} (${size} bytes).`)
        const length = Math.min(CHUNK_BYTES, size - offset)
        const buf = Buffer.alloc(length)
        const fh = await open(path, 'r')
        try {
          let read = 0
          while (read < length) {
            const { bytesRead } = await fh.read(buf, read, length - read, offset + read)
            if (bytesRead === 0) break
            read += bytesRead
          }
          const end = offset + read
          return { b64: buf.subarray(0, read).toString('base64'), next: end < size ? end : null, bytes: size }
        } finally {
          await fh.close()
        }
      })
    )

    const mutate = <I, E extends object>(reason: string, fn: (store: ProofStore, input: I, ws: WorkspaceInfo) => Promise<E>) =>
      guard(async (input: I): Promise<PanelState & E> => {
        const target = await resolveTarget(wsId(input))
        if (!target.ws) await requireWorkspace(wsId(input))
        const ws = target.ws!
        const store = await storeFor(ws.path)
        const extra = await fn(store, input, ws)
        notifyNow(reason)
        arm(watchedRoot)
        return { ...(await stateOf(target)), ...extra }
      })

    panels.handle(
      'proofs.start',
      mutate('start', async (store, input: { auto?: boolean; video?: boolean } | null) => {
        const auto = input?.auto !== false
        // Video needs the recorder; a manual session never asks for it.
        await store.start(auto ? { auto, ...RECORDER_LIMITS, ...(input?.video === true ? { video: true } : {}) } : { auto })
        return {}
      })
    )
    panels.handle(
      'proofs.snap',
      mutate('snap', async (store, input: { label?: string } | null) => {
        const label = typeof input?.label === 'string' && input.label.trim() ? input.label.trim() : undefined
        const { warnings } = await store.snap({ autoStart: true, ...(label ? { label } : {}) })
        return { warnings }
      })
    )
    panels.handle(
      'proofs.finish',
      mutate('finish', async (store, input: { fps?: number } | null) => {
        const proof = await store.finish(typeof input?.fps === 'number' ? { fps: input.fps } : {})
        return { proofId: proof.id, warnings: Array.isArray(proof.warnings) ? proof.warnings : [] }
      })
    )
    panels.handle(
      'proofs.cancel',
      mutate('cancel', async (store) => {
        await store.cancel()
        return {}
      })
    )
    panels.handle(
      'proofs.delete',
      mutate('delete', async (store, input: { id: string }) => {
        if (typeof input?.id !== 'string' || !input.id) throw panelError('invalid', 'A proof id is required.')
        await store.remove(input.id)
        return {}
      })
    )

    panels.handle(
      'proofs.open',
      guard(async (input: { workspaceId?: string; id: string }) => {
        const ws = await requireWorkspace(wsId(input))
        const proof = await findProof(ws, input?.id)
        if (!existsSync(proof.path)) throw panelError('not_found', `${proof.id}.gif is gone from disk.`)
        const rel = relative(ws.path, proof.path)
        if (!rel || rel.startsWith('..')) throw panelError('invalid', `${proof.path} is outside ${ws.name}.`)
        // editor.open wants a path relative to the workspace root (absolute ones are refused).
        await api.host.call('editor.open', { workspaceId: ws.id, path: rel.split(sep).join('/') })
        return { opened: true }
      })
    )

    panels.handle(
      'proofs.copy',
      guard(async (input: { text: string }) => {
        if (typeof input?.text !== 'string') throw panelError('invalid', 'Nothing to copy.')
        const tool = await copyText(input.text)
        return { copied: tool !== null, tool }
      })
    )

    api.commands.register('proof.start', () => runCommand('start'))
    api.commands.register('proof.snap', () => runCommand('snap'))
    api.commands.register('proof.finish', () => runCommand('finish'))

    api.events.on('workspace.changed', async () => {
      await rearm()
      notify('workspace')
    })
    api.events.on('agent.status.changed', () => notify('agent'))

    // A restarted worker may target another workspace (a restored pin): open panels fetch again.
    void rearm().then(() => notify('worker started'))
  }

  function deactivate(): void {
    disarm()
    watchedRoot = null
    if (postTimer) clearTimeout(postTimer)
    postTimer = null
    orca = null
  }

  return { activate, deactivate }
}

// ----- clipboard ----------------------------------------------------------------------------

/** Orca starts workers without DISPLAY or WAYLAND_DISPLAY; find the session's sockets. */
function displayEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const runtime = env.XDG_RUNTIME_DIR
  if (!env.WAYLAND_DISPLAY && runtime) {
    try {
      const sock = readdirSync(runtime).find((n) => /^wayland-\d+$/.test(n))
      if (sock) env.WAYLAND_DISPLAY = sock
    } catch {
      // no runtime dir
    }
  }
  if (!env.DISPLAY && existsSync('/tmp/.X11-unix/X0')) env.DISPLAY = ':0'
  return env
}

type ClipTool = { cmd: string; args: string[]; when: () => boolean }

const CLIP_TOOLS: ClipTool[] = [
  { cmd: 'pbcopy', args: [], when: () => process.platform === 'darwin' },
  { cmd: 'clip.exe', args: [], when: () => process.platform === 'win32' || !!process.env.WSL_DISTRO_NAME },
  { cmd: 'wl-copy', args: [], when: () => !!displayEnv().WAYLAND_DISPLAY },
  { cmd: 'xclip', args: ['-selection', 'clipboard'], when: () => !!displayEnv().DISPLAY },
  { cmd: 'xsel', args: ['--clipboard', '--input'], when: () => !!displayEnv().DISPLAY }
]

function pipeTo(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(ok)
    }
    // stdout/stderr ignored: wl-copy and xclip fork a server that keeps them open.
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], env: displayEnv() })
    const timer = setTimeout(() => {
      child.kill()
      finish(false)
    }, 3000)
    child.on('error', () => finish(false))
    child.on('exit', (code) => finish(code === 0))
    child.stdin.on('error', () => finish(false))
    child.stdin.end(text)
  })
}

export async function copyToSystemClipboard(text: string): Promise<string | null> {
  const tools = CLIP_TOOLS.filter((t) => t.when())
  for (const t of tools.length ? tools : CLIP_TOOLS) {
    if (await pipeTo(t.cmd, t.args, text)) return t.cmd
  }
  return null
}
