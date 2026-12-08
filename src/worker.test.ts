// The worker against Orca's mock host and an in-memory proof store (GIF bytes on a temp disk).
import { afterEach, assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import type { Preflight, Proof, ProofStore, ProofStoreOptions, Session, StartOptions } from './core/types.ts'
import type { PanelState } from './protocol.ts'
import { CHUNK_BYTES, createWorker, RECORDER_LIMITS, type StoreModule, type Watch } from './worker-app.ts'
import { resolveProofDir } from './core/storage.ts'

const WS = 'identity:wt2:local:aaa'
const OTHER = 'identity:wt2:local:bbb'
const REMOTE = 'identity:wt2:ssh:ccc'

class FakeProofError extends Error {
  code: string
  hint?: string
  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.code = code
    if (hint) this.hint = hint
  }
}

type Fake = {
  module: StoreModule
  created: ProofStoreOptions[]
  starts: StartOptions[]
  proofs: Map<string, Proof[]>
  sessions: Map<string, Session | null>
  ffmpegOk: (opts: ProofStoreOptions) => boolean
}

function fakeStore(): Fake {
  const fake: Fake = {
    created: [],
    starts: [],
    proofs: new Map(),
    sessions: new Map(),
    ffmpegOk: (o) => !o.ffmpegBin || o.ffmpegBin === 'ffmpeg',
    module: null as unknown as StoreModule
  }
  fake.module = {
    proofMarkdown: (p) => `![GIF proof: ${p.labels[0] ?? p.id}](${p.embedPath})`,
    createProofStore(opts) {
      fake.created.push(opts)
      const root = opts.root
      const list = () => fake.proofs.get(root) ?? []
      const missing = () =>
        new FakeProofError('ffmpeg_missing', 'ffmpeg was not found', 'Install it: sudo dnf install ffmpeg')
      const store: ProofStore = {
        root,
        dir: resolveProofDir(root),
        async preflight(): Promise<Preflight> {
          const ok = fake.ffmpegOk(opts)
          return {
            ffmpeg: { ok, version: ok ? '7.0' : null, drawtext: ok, hint: ok ? null : 'Install it: sudo dnf install ffmpeg' },
            orca: { ok: true },
            screencast: { ok: true, backend: 'gnome', reason: 'GNOME can record the Orca window.' }
          }
        },
        async start(o = {}) {
          mkdirSync(store.dir, { recursive: true })
          if (fake.sessions.get(root)) throw new FakeProofError('session_active', 'A session is already recording', 'Pass --force to replace it.')
          fake.starts.push(o)
          const recorder = o.auto
            ? { pid: 4242, intervalMs: 1000, source: 'auto' as const, startedAt: 1, maxFrames: 120, maxSeconds: 600 }
            : null
          const video = o.auto && o.video
            ? ({ backend: 'gnome', pid: 4343, file: 'screen.webm', startedAt: 1, log: 'screen.log', scale: null } as NonNullable<Session['video']>)
            : null
          const s: Session = { id: 's1', startedAt: 1, worktree: root, branch: 'main', frames: [], recorder, pointer: [], video }
          fake.sessions.set(root, s)
          return s
        },
        async snap(o = {}) {
          if (!fake.ffmpegOk(opts)) throw missing()
          let s = fake.sessions.get(root) ?? null
          if (!s) {
            if (!o.autoStart) throw new FakeProofError('no_session', 'No session is recording')
            s = await store.start()
          }
          const frame = {
            file: `frame-${String(s.frames.length + 1).padStart(3, '0')}.png`,
            label: o.label ?? null,
            at: 2,
            source: 'file' as const,
            auto: false
          }
          s.frames.push(frame)
          return { session: s, frame, warnings: [] }
        },
        async finish() {
          if (!fake.ffmpegOk(opts)) throw missing()
          const s = fake.sessions.get(root)
          if (!s) throw new FakeProofError('no_session', 'No session is recording', 'Run orca-gif-proof start first.')
          const id = `proof-${list().length + 1}`
          const path = join(store.dir, `${id}.gif`)
          writeFileSync(path, Buffer.from('GIF89a'))
          const p = proof(root, id, 100 + list().length, 6)
          fake.proofs.set(root, [p, ...list()])
          fake.sessions.set(root, null)
          return { ...p, warnings: ["The GIF is 11 MB, over GitHub's 10 MB image limit."] }
        },
        async autoSnap() {
          throw new FakeProofError('no_session', 'No session is recording')
        },
        async cancel() {
          fake.sessions.set(root, null)
        },
        async active() {
          return fake.sessions.get(root) ?? null
        },
        async list() {
          return list()
        },
        async remove(id) {
          if (!list().some((p) => p.id === id)) throw new FakeProofError('not_found', `No proof named ${id}`)
          fake.proofs.set(
            root,
            list().filter((p) => p.id !== id)
          )
        }
      }
      return store
    }
  }
  return fake
}

function proof(root: string, id: string, createdAt: number, bytes: number, labels: string[] = []): Proof {
  return {
    id,
    path: join(resolveProofDir(root), `${id}.gif`),
    embedPath: `${resolveProofDir(root) === join(root, '.gif-proofs') ? '.gif-proofs' : '.orca/gif-proofs'}/${id}.gif`,
    createdAt,
    worktree: root,
    worktreeName: 'wt',
    branch: 'main',
    frameCount: 3,
    fps: 2,
    width: 320,
    height: 200,
    bytes,
    labels,
    sessionId: 's0',
    durationMs: 1500,
    video: null
  }
}

let root: string
let other: string
let worker: TestWorker | undefined
let deactivate: (() => void) | undefined

afterEach(async () => {
  await worker?.deactivate()
  deactivate?.()
  worker = undefined
  rmSync(root, { recursive: true, force: true })
  rmSync(other, { recursive: true, force: true })
})

async function setup(opts: { copied?: string | null; focused?: string | null; workerFactory?: typeof createWorker; legacy?: boolean; watch?: Watch | 'real'; prepare?: (root: string) => void } = {}) {
  root = mkdtempSync(join(tmpdir(), 'gif-proof-ws-'))
  other = mkdtempSync(join(tmpdir(), 'gif-proof-other-'))
  if (opts.legacy !== false) {
    mkdirSync(join(root, '.orca', 'gif-proofs'), { recursive: true })
    mkdirSync(join(other, '.orca', 'gif-proofs'), { recursive: true })
  }
  opts.prepare?.(root)
  const focused = opts.focused === undefined ? WS : opts.focused
  const host = mockHost({
    results: {
      'workspace.readContext': focused ? { workspaceId: focused, branch: 'main', displayName: 'wt', terminals: [] } : null,
      'workspace.list': {
        workspaces: [
          { id: WS, kind: 'worktree', name: 'My worktree', path: root, branch: 'main', hostId: 'local' },
          { id: OTHER, kind: 'folder', name: 'Other', path: other, branch: null, hostId: null },
          { id: REMOTE, kind: 'worktree', name: 'Far away', path: '/srv/x', branch: 'dev', hostId: 'ssh:box' }
        ],
        truncated: false
      },
      'editor.open': { opened: true }
    }
  })
  const fake = fakeStore()
  const copies: string[] = []
  const app = (opts.workerFactory ?? createWorker)({
    loadStore: async () => fake.module,
    watch: opts.watch === 'real' ? undefined : opts.watch ?? null,
    debounceMs: 0,
    orcaBin: null,
    copyText: async (text) => {
      copies.push(text)
      return opts.copied === undefined ? 'wl-copy' : opts.copied
    }
  })
  deactivate = app.deactivate
  worker = await mountWorker({ default: app.activate, deactivate: app.deactivate }, { host })
  return { worker, host, fake, copies }
}

async function rejection(p: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await p
  } catch (err) {
    return err as Error & { code?: string }
  }
  throw new Error('expected a rejection')
}

test('normal panel startup uses neutral storage and internal Markdown in a new project', async () => {
  const { worker, fake, copies } = await setup({ legacy: false })
  fake.proofs.set(root, [proof(root, 'new', 20, 6, ['Saved'])])
  const state = await worker.request('proofs.state', {}) as PanelState
  assert.equal(state.proofs[0].embedPath, '.gif-proofs/new.gif')
  assert.equal(state.proofs[0].path, join(root, '.gif-proofs/new.gif'))
  await worker.request('proofs.copy', { text: state.proofs[0].markdown })
  assert.deepEqual(copies, ['![GIF proof: Saved](.gif-proofs/new.gif)'])
})

test('watchers follow storage creation and fallback without rescanning unrelated project edits', async () => {
  type Observed = { recursive: boolean; change: Parameters<Watch>[2] }
  const observed = new Map<string, Observed>()
  const watch: Watch = (path, opts, change) => {
    const entry = { recursive: opts.recursive, change }
    observed.set(path, entry)
    return { close: () => { if (observed.get(path) === entry) observed.delete(path) } }
  }
  const { worker, fake } = await setup({ legacy: false, watch })
  const settle = () => new Promise(resolve => setTimeout(resolve, 10))
  await worker.request('proofs.state', {})
  await settle()
  assert.equal(observed.get(root)?.recursive, false)
  const posts = worker.posts.length
  writeFileSync(join(root, 'unrelated.txt'), 'ordinary project edit')
  observed.get(root)!.change('change', 'unrelated.txt')
  observed.get(root)!.change('change', Buffer.from('unrelated.txt'))
  await settle()
  assert.equal(worker.posts.length, posts, 'parent events with unchanged storage do not refresh panels')

  const neutral = join(root, '.gif-proofs')
  mkdirSync(join(neutral, 's1'), { recursive: true })
  writeFileSync(join(neutral, 's1/session.json'), JSON.stringify({ id: 's1', frames: [] }))
  writeFileSync(join(neutral, 'active.json'), JSON.stringify({ sessionId: 's1' }))
  observed.get(root)!.change()
  await settle()
  assert.equal(observed.get(neutral)?.recursive, true)
  assert.ok(worker.posts.length > posts)
  const legacyParent = join(root, '.orca')
  mkdirSync(legacyParent)
  observed.get(root)!.change()
  const legacy = join(legacyParent, 'gif-proofs')
  mkdirSync(legacy)
  observed.get(legacyParent)!.change()
  assert.equal(observed.has(neutral), true, 'legacy creation leaves an active neutral recording selected')
  assert.equal(observed.get(legacy)?.recursive, true, 'the other store stays watched for active-session changes')
  await worker.request('proofs.state', {})
  assert.equal(fake.created.length, 1, 'cached store still addresses the active neutral recording')

  rmSync(join(neutral, 'active.json'))
  observed.get(neutral)!.change()
  assert.equal(observed.get(legacy)?.recursive, true)
  assert.equal(observed.get(neutral)?.recursive, true, 'both stores stay watched across selection changes')
  await worker.request('proofs.state', {})
  assert.equal(fake.created.length, 2, 'cache resolves again when the selected store changes')
  rmSync(legacy, { recursive: true })
  observed.get(legacyParent)!.change()
  assert.equal(observed.get(neutral)?.recursive, true, 'removing legacy storage falls back to neutral storage')
  await worker.deactivate()
  assert.equal(observed.size, 0, 'all watchers close when the worker stops')
})

const filePosts = (worker: TestWorker) => worker.posts.filter(p => p.event === 'proofs.changed' && (p.payload as { reason: string }).reason === 'files').length

async function waitForFilePost(worker: TestWorker, before: number): Promise<void> {
  const until = Date.now() + 2000
  while (Date.now() < until) {
    if (filePosts(worker) > before) return
    await delay(10)
  }
  assert.ok(filePosts(worker) > before, 'a real filesystem write must notify the panel')
}

test('real filesystem: starting a session in an existing nonselected store wakes the panel and switches its cache', async () => {
  const { worker, fake } = await setup({
    watch: 'real',
    prepare: root => {
      const neutral = join(root, '.gif-proofs')
      mkdirSync(join(neutral, 'neutral-session'), { recursive: true })
      writeFileSync(join(neutral, 'neutral-session/session.json'), JSON.stringify({ id: 'neutral-session', frames: [] }))
      writeFileSync(join(neutral, 'active.json'), JSON.stringify({ sessionId: 'neutral-session' }))
    },
  })
  await worker.request('proofs.state', {})
  await delay(100)
  assert.equal(resolveProofDir(root), join(root, '.gif-proofs'))
  assert.equal(fake.created.length, 1)
  const before = filePosts(worker)
  const legacy = join(root, '.orca/gif-proofs')
  mkdirSync(join(legacy, 'legacy-session'))
  writeFileSync(join(legacy, 'legacy-session/session.json'), JSON.stringify({ id: 'legacy-session', frames: [] }))
  writeFileSync(join(legacy, 'active.json'), JSON.stringify({ sessionId: 'legacy-session' }))
  assert.equal(resolveProofDir(root), legacy, 'both active sessions retain legacy precedence')
  await waitForFilePost(worker, before)
  await worker.request('proofs.state', {})
  assert.equal(fake.created.length, 2, 'the notification lets the panel select the legacy store')
  await delay(150)
  const quiet = filePosts(worker)
  writeFileSync(join(root, 'unrelated.txt'), 'ordinary project edit')
  writeFileSync(join(root, '.orca/unrelated.json'), '{}')
  await delay(150)
  assert.equal(filePosts(worker), quiet, 'unrelated root and legacy-parent writes do not refresh the panel')
})

test('real filesystem: deleting and immediately recreating the selected folder does not orphan its watcher', async () => {
  const { worker, fake } = await setup({ legacy: false, watch: 'real', prepare: root => mkdirSync(join(root, '.gif-proofs')) })
  await worker.request('proofs.state', {})
  await delay(100)
  const dir = join(root, '.gif-proofs')
  rmSync(dir, { recursive: true })
  mkdirSync(dir)
  // Let removal/replacement events drain so they cannot satisfy the later write assertion.
  await delay(150)
  const before = filePosts(worker)
  writeFileSync(join(dir, 'after-replacement.gif'), 'GIF89a')
  await waitForFilePost(worker, before)
  await worker.request('proofs.state', {})
  assert.equal(fake.created.length, 1, 'same-path replacement keeps the store cache while reattaching its watcher')
})

test('state for the focused workspace, newest first, with Markdown', async () => {
  const { worker, fake } = await setup()
  fake.proofs.set(root, [proof(root, 'b', 20, 10, ['Saved']), proof(root, 'a', 10, 10)])
  const state = (await worker.request('proofs.state', {})) as PanelState
  assert.equal(state.workspace?.id, WS)
  assert.equal(state.workspace?.name, 'My worktree')
  assert.equal(state.workspace?.branch, 'main')
  assert.equal(state.unavailable, null)
  assert.equal(state.preflight?.ffmpeg.ok, true)
  assert.deepEqual(
    state.proofs.map((p) => [p.id, p.markdown]),
    [
      ['b', '![GIF proof: Saved](.orca/gif-proofs/b.gif)'],
      ['a', '![GIF proof: a](.orca/gif-proofs/a.gif)']
    ]
  )
  assert.equal(fake.created[0].root, root)
  assert.deepEqual(worker.refusals, [])
})

test('no focused workspace, and a remote one, give workspace null with the reason', async () => {
  const { worker } = await setup({ focused: null })
  const none = (await worker.request('proofs.state', null)) as PanelState
  assert.equal(none.workspace, null)
  assert.deepEqual(none.unavailable, { reason: 'none' })
  const remote = (await worker.request('proofs.state', { workspaceId: REMOTE })) as PanelState
  assert.equal(remote.workspace, null)
  assert.deepEqual(remote.unavailable, { reason: 'remote', name: 'Far away', hostId: 'ssh:box' })
  const err = await rejection(worker.request('proofs.snap', { workspaceId: REMOTE }))
  assert.match(err.message, /not_local: Far away is on another machine/)
})

test('debug.config pins a workspace and overrides ffmpeg, then resets', async () => {
  const { worker, fake } = await setup()
  fake.proofs.set(other, [proof(other, 'o', 5, 4)])
  const cfg = await worker.request('debug.config', { workspaceId: OTHER, ffmpegBin: '/nope/ffmpeg' })
  assert.deepEqual(cfg, { workspaceId: OTHER, ffmpegBin: '/nope/ffmpeg', noClipboard: false, videoStandIn: false })
  assert.ok(worker.posts.some((p) => p.event === 'proofs.changed'))
  const state = (await worker.request('proofs.state', {})) as PanelState
  assert.equal(state.workspace?.id, OTHER)
  assert.equal(state.workspace?.branch, null)
  assert.deepEqual(state.debug, { workspaceId: OTHER, ffmpegBin: '/nope/ffmpeg', noClipboard: false, videoStandIn: false })
  assert.equal(state.preflight?.ffmpeg.ok, false)
  assert.match(state.preflight?.ffmpeg.hint ?? '', /dnf install ffmpeg/)
  assert.equal(fake.created.at(-1)?.ffmpegBin, '/nope/ffmpeg')
  // An explicit workspaceId still wins over the pin.
  assert.equal(((await worker.request('proofs.state', { workspaceId: WS })) as PanelState).workspace?.id, WS)
  const bad = await rejection(worker.request('debug.config', { workspaceId: 'identity:nope' }))
  assert.match(bad.message, /unknown_workspace/)
  assert.deepEqual(await worker.request('debug.config', { workspaceId: null, ffmpegBin: null }), {
    workspaceId: null,
    ffmpegBin: null,
    noClipboard: false,
    videoStandIn: false
  })
  assert.equal(((await worker.request('proofs.state', {})) as PanelState).workspace?.id, WS)
})

test('proofs.read answers a GIF in pieces that reassemble to the same bytes', async () => {
  const { worker, fake } = await setup()
  const bytes = randomBytes(CHUNK_BYTES * 2 + 1234)
  writeFileSync(join(root, '.orca', 'gif-proofs', 'big.gif'), bytes)
  fake.proofs.set(root, [proof(root, 'big', 1, bytes.length)])
  const pieces: Buffer[] = []
  let offset: number | null = 0
  let calls = 0
  while (offset !== null) {
    const out = (await worker.request('proofs.read', { id: 'big', offset })) as { b64: string; next: number | null; bytes: number }
    assert.equal(out.bytes, bytes.length)
    assert.ok(out.b64.length < 1024 * 1024, 'each answer stays under 1 MiB')
    pieces.push(Buffer.from(out.b64, 'base64'))
    offset = out.next
    calls++
  }
  assert.equal(calls, 3)
  assert.ok(Buffer.concat(pieces).equals(bytes))
  const missing = await rejection(worker.request('proofs.read', { id: 'gone', offset: 0 }))
  assert.match(missing.message, /^not_found: /)
})

test("proofs.read with kind: 'video' answers the proof's MP4; a proof without one is not_found", async () => {
  const { worker, fake } = await setup()
  const gif = Buffer.from('GIF89a-the-gif')
  const mp4 = randomBytes(CHUNK_BYTES + 99)
  const dir = join(root, '.orca', 'gif-proofs')
  writeFileSync(join(dir, 'clip.gif'), gif)
  writeFileSync(join(dir, 'clip.mp4'), mp4)
  writeFileSync(join(dir, 'still.gif'), gif)
  const video = { path: join(dir, 'clip.mp4'), bytes: mp4.length, fps: 30, durationMs: 4000, width: 640, height: 400 }
  fake.proofs.set(root, [{ ...proof(root, 'clip', 2, gif.length), video }, proof(root, 'still', 1, gif.length)])
  type Piece = { b64: string; next: number | null; bytes: number }
  const first = (await worker.request('proofs.read', { id: 'clip', offset: 0, kind: 'video' })) as Piece
  assert.equal(first.bytes, mp4.length)
  assert.equal(first.next, CHUNK_BYTES)
  const rest = (await worker.request('proofs.read', { id: 'clip', offset: CHUNK_BYTES, kind: 'video' })) as Piece
  assert.equal(rest.next, null)
  assert.ok(Buffer.concat([Buffer.from(first.b64, 'base64'), Buffer.from(rest.b64, 'base64')]).equals(mp4))
  // No kind, or kind: 'gif': the GIF, as before.
  for (const kind of [undefined, 'gif'] as const) {
    const out = (await worker.request('proofs.read', { id: 'clip', offset: 0, ...(kind ? { kind } : {}) })) as Piece
    assert.ok(Buffer.from(out.b64, 'base64').equals(gif))
  }
  const none = await rejection(worker.request('proofs.read', { id: 'still', offset: 0, kind: 'video' }))
  assert.match(none.message, /^not_found: still has no video\.$/)
})

test('proofs.start passes video only with the recorder; finish answers the proof warnings', async () => {
  const { worker, fake } = await setup()
  const vid = (await worker.request('proofs.start', { video: true })) as PanelState
  assert.equal(fake.starts.at(-1)?.video, true)
  assert.equal(vid.active?.video?.backend, 'gnome')
  assert.equal(vid.preflight?.screencast.ok, true)
  await worker.request('proofs.snap', null)
  const done = (await worker.request('proofs.finish', {})) as PanelState & { warnings: string[] }
  assert.deepEqual(done.warnings, ["The GIF is 11 MB, over GitHub's 10 MB image limit."])
  await worker.request('proofs.start', { auto: false, video: true })
  assert.equal(fake.starts.at(-1)?.video, undefined, 'a manual session never records video')
  await worker.request('proofs.cancel', {})
  await worker.request('proofs.start', {})
  assert.equal(fake.starts.at(-1)?.video, undefined)
})

test('panel mutations answer the new state and post proofs.changed', async () => {
  const { worker } = await setup()
  const snap = (await worker.request('proofs.snap', { label: 'Opened settings' })) as PanelState & { warnings: string[] }
  assert.equal(snap.active?.frames.length, 1)
  assert.equal(snap.active?.frames[0].label, 'Opened settings')
  assert.deepEqual(snap.warnings, [])
  assert.ok(worker.posts.some((p) => p.event === 'proofs.changed' && (p.payload as { reason: string }).reason === 'snap'))
  await worker.request('proofs.snap', null)
  const done = (await worker.request('proofs.finish', {})) as PanelState & { proofId: string }
  assert.equal(done.proofId, 'proof-1')
  assert.equal(done.active, null)
  assert.deepEqual(
    done.proofs.map((p) => p.id),
    ['proof-1']
  )
  const before = worker.posts.length
  const after = (await worker.request('proofs.delete', { id: 'proof-1' })) as PanelState
  assert.deepEqual(after.proofs, [])
  assert.equal(worker.posts.length, before + 1)
  assert.equal(worker.posts.at(-1)?.event, 'proofs.changed')
})

test('proofs.start starts the recorder by default; auto: false gives a manual session', async () => {
  const { worker, fake } = await setup()
  const live = (await worker.request('proofs.start', {})) as PanelState
  assert.equal(fake.starts.at(-1)?.auto, true)
  // The limits the panel promises are the ones the recorder gets.
  assert.deepEqual(live.recorderLimits, RECORDER_LIMITS)
  assert.equal(fake.starts.at(-1)?.maxSeconds, RECORDER_LIMITS.maxSeconds)
  assert.equal(fake.starts.at(-1)?.maxFrames, RECORDER_LIMITS.maxFrames)
  assert.equal(live.active?.recorder?.pid, 4242)
  assert.ok(worker.posts.some((p) => p.event === 'proofs.changed' && (p.payload as { reason: string }).reason === 'start'))
  const busy = await rejection(worker.request('proofs.start', {}))
  assert.match(busy.message, /^session_active: /)
  await worker.request('proofs.cancel', {})
  const manual = (await worker.request('proofs.start', { auto: false })) as PanelState
  assert.equal(fake.starts.at(-1)?.auto, false)
  assert.equal(manual.active?.recorder, null)
  assert.equal(fake.starts.at(-1)?.maxSeconds, undefined)
})

test('Capture Proof Frame with nothing recording starts a manual session', async () => {
  const { worker, fake } = await setup()
  assert.equal(await worker.command('proof.snap'), 'Frame 1 captured.')
  assert.equal(fake.starts.at(-1)?.auto, undefined)
  const state = (await worker.request('proofs.state', {})) as PanelState
  assert.equal(state.active?.recorder, null)
  assert.equal(state.active?.frames.length, 1)
})

test('cancel drops the session', async () => {
  const { worker } = await setup()
  await worker.request('proofs.snap', {})
  const state = (await worker.request('proofs.cancel', {})) as PanelState
  assert.equal(state.active, null)
})

test("store error codes reach the caller as '<code>: <message>', without the store's CLI hints", async () => {
  const { worker } = await setup()
  const del = await rejection(worker.request('proofs.delete', { id: 'nope' }))
  assert.match(del.message, /^not_found: No proof named nope/)
  const fin = await rejection(worker.request('proofs.finish', {}))
  assert.equal(fin.message, 'no_session: No session is recording.')
  await worker.request('proofs.start', {})
  const again = await rejection(worker.request('proofs.start', {}))
  assert.equal(again.message, 'session_active: A session is already recording.')
  await worker.request('proofs.cancel', {})
  // ffmpeg_missing keeps its hint: it is the install command.
  await worker.request('debug.config', { ffmpegBin: '/nope/ffmpeg' })
  const snap = await rejection(worker.request('proofs.snap', {}))
  assert.match(snap.message, /^ffmpeg_missing: ffmpeg was not found\. Install it: sudo dnf install ffmpeg$/)
  const unknown = await rejection(worker.request('proofs.state', { workspaceId: 'identity:zzz' }))
  assert.match(unknown.message, /^unknown_workspace: /)
})

test('a store module that fails to load is store_unavailable', async () => {
  root = mkdtempSync(join(tmpdir(), 'gif-proof-ws-'))
  other = mkdtempSync(join(tmpdir(), 'gif-proof-other-'))
  const app = createWorker({ loadStore: async () => Promise.reject(new Error('boom')), watch: null, orcaBin: null })
  deactivate = app.deactivate
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: WS, branch: 'main', displayName: 'wt', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: WS, kind: 'worktree', name: 'W', path: root, branch: 'main', hostId: 'local' }],
        truncated: false
      }
    }
  })
  worker = await mountWorker({ default: app.activate, deactivate: app.deactivate }, { host })
  const err = await rejection(worker.request('proofs.state', {}))
  assert.match(err.message, /^store_unavailable: The proof store failed to load: boom/)
})

test('proofs.open opens the GIF by its path relative to the workspace', async () => {
  const { worker, host, fake } = await setup()
  writeFileSync(join(root, '.orca', 'gif-proofs', 'a.gif'), Buffer.from('GIF89a'))
  fake.proofs.set(root, [proof(root, 'a', 1, 6), proof(root, 'ghost', 0, 6)])
  assert.deepEqual(await worker.request('proofs.open', { id: 'a' }), { opened: true })
  assert.deepEqual(host.callsOf('editor.open').at(-1), { workspaceId: WS, path: '.orca/gif-proofs/a.gif' })
  const gone = await rejection(worker.request('proofs.open', { id: 'ghost' }))
  assert.match(gone.message, /^not_found: ghost\.gif is gone/)
  assert.deepEqual(worker.refusals, [])
})

test('proofs.copy reports whether a clipboard tool worked', async () => {
  const ok = await setup()
  assert.deepEqual(await ok.worker.request('proofs.copy', { text: '![x](y.gif)' }), { copied: true, tool: 'wl-copy' })
  assert.deepEqual(ok.copies, ['![x](y.gif)'])
})

test('proofs.copy says copied: false when no tool works', async () => {
  const none = await setup({ copied: null })
  assert.deepEqual(await none.worker.request('proofs.copy', { text: 't' }), { copied: false, tool: null })
})

test('debug.config noClipboard makes copy find no tool without calling one', async () => {
  const { worker, copies } = await setup()
  await worker.request('debug.config', { noClipboard: true })
  assert.deepEqual(await worker.request('proofs.copy', { text: 't' }), { copied: false, tool: null })
  assert.deepEqual(copies, [])
  assert.equal(((await worker.request('proofs.state', {})) as PanelState).debug.noClipboard, true)
  await worker.request('debug.config', { noClipboard: false })
  assert.deepEqual(await worker.request('proofs.copy', { text: 't' }), { copied: true, tool: 'wl-copy' })
})

test('proofs.state fresh re-runs the ffmpeg check; otherwise it is cached', async () => {
  const { worker, fake } = await setup()
  let calls = 0
  const ok = fake.ffmpegOk
  fake.ffmpegOk = (o) => (calls++, ok(o))
  await worker.request('proofs.state', {})
  await worker.request('proofs.state', {})
  assert.equal(calls, 1)
  await worker.request('proofs.state', { fresh: true })
  assert.equal(calls, 2)
})

test('palette commands answer one sentence each', async () => {
  const { worker, fake } = await setup()
  assert.equal(
    await worker.command('proof.start'),
    'Recording a proof in My worktree: a frame is kept whenever the picture changes; run "Export Proof GIF" to stop and save it.'
  )
  assert.equal(fake.starts.at(-1)?.auto, true)
  assert.equal(await worker.command('proof.start'), 'Could not start recording: A session is already recording.')
  assert.equal(await worker.command('proof.snap'), 'Frame 1 captured.')
  assert.equal(await worker.command('proof.finish'), 'GIF saved: .orca/gif-proofs/proof-1.gif (3 frames).')
  assert.equal(await worker.command('proof.finish'), 'Could not export the GIF: No session is recording.')
  await worker.request('debug.config', { ffmpegBin: '/nope/ffmpeg' })
  assert.equal(
    await worker.command('proof.snap'),
    'Could not capture a frame: ffmpeg was not found. Install it: sudo dnf install ffmpeg.'
  )
  assert.ok(worker.posts.some((p) => p.event === 'proofs.changed' && (p.payload as { reason: string }).reason === 'command snap'))
})

test('commands with no focused workspace say what to do', async () => {
  const { worker } = await setup({ focused: null })
  assert.equal(await worker.command('proof.snap'), 'No workspace is focused. Open a worktree in Orca first.')
})

test('workspace and agent events post proofs.changed', async () => {
  const { worker } = await setup()
  const before = worker.posts.length
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', state: 'done', receivedAt: 1 })
  await worker.emit('workspace.changed', { context: null })
  await new Promise((r) => setTimeout(r, 5))
  assert.ok(worker.posts.slice(before).some((p) => p.event === 'proofs.changed'))
})

test('debug.press: one panel claims, the rest stand down, and the result comes back', async () => {
  const { worker } = await setup()
  const press = worker.request('debug.press', { control: 'copy', proofId: 'a', timeoutMs: 2000 }) as Promise<{
    ok: boolean
    detail: string
    panels: number
  }>
  await new Promise((r) => setTimeout(r, 5))
  const post = worker.posts.find((p) => p.event === 'debug.press')
  assert.ok(post)
  const { nonce, control, proofId } = post.payload as { nonce: string; control: string; proofId: string }
  assert.equal(control, 'copy')
  assert.equal(proofId, 'a')
  assert.deepEqual(await worker.request('debug.claim', { nonce }, { panel: 'one' }), { go: true })
  assert.deepEqual(await worker.request('debug.claim', { nonce }, { panel: 'two' }), { go: false })
  await worker.request('debug.result', { nonce, ok: true, detail: 'Copied via wl-copy: x' })
  assert.deepEqual(await press, { ok: true, detail: 'Copied via wl-copy: x', panels: 2 })
})

test('debug.press with no panel times out with no_panel', async () => {
  const { worker } = await setup()
  const out = (await worker.request('debug.press', { control: 'record', timeoutMs: 100 })) as { ok: boolean; detail: string }
  assert.equal(out.ok, false)
  assert.match(out.detail, /^no_panel: /)
  assert.match(out.detail, /orca plugin open local\.agent-gif-proof --panel gif-proofs$/)
})

for (const pluginKey of ['matercomus.agent-gif-proof', 'fork-owner.agent-gif-proof']) {
  test(`debug.press open hint names this installed plugin: ${pluginKey}`, async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'gif-proof-identity-'))
    try {
      const pluginDir = join(fixture, 'plugins', pluginKey, 'a'.repeat(64))
      await mkdir(join(pluginDir, 'src/core'), { recursive: true })
      await writeFile(join(fixture, 'package.json'), '{"type":"module"}')
      await writeFile(join(pluginDir, 'orca-plugin.json'), '{"id":"agent-gif-proof"}')
      for (const file of ['worker-app.ts', 'core/plugin-identity.ts', 'core/storage.ts', 'core/proof-paths.ts']) {
        await cp(fileURLToPath(new URL(file, import.meta.url)), join(pluginDir, 'src', file))
      }
      const relocated = await import(pathToFileURL(join(pluginDir, 'src/worker-app.ts')).href)
      const { worker } = await setup({ workerFactory: relocated.createWorker })
      const out = await worker.request('debug.press', { control: 'record', timeoutMs: 100 }) as { ok: boolean; detail: string }
      assert.equal(out.ok, false)
      assert.equal(out.detail, `no_panel: No GIF Proofs panel answered within 100 ms. Open it with: orca plugin open ${pluginKey} --panel gif-proofs`)
    } finally {
      await rm(fixture, { recursive: true, force: true })
    }
  })
}

test('missing video fields read as null; debug videoStandIn gives a proof its MP4 and offers video', async () => {
  const { worker, fake } = await setup()
  const dir = join(root, '.orca', 'gif-proofs')
  writeFileSync(join(dir, 'clip.gif'), Buffer.from('GIF89a'))
  const { video: _v, ...old } = proof(root, 'clip', 1, 6)
  fake.proofs.set(root, [old as Proof])
  const before = (await worker.request('proofs.state', {})) as PanelState
  assert.equal(before.proofs[0].video, null, 'a store from before video')
  writeFileSync(join(dir, 'clip.mp4'), Buffer.from('mp4-bytes'))
  assert.equal(((await worker.request('proofs.state', {})) as PanelState).proofs[0].video, null, 'off: the MP4 is not looked for')
  await worker.request('debug.config', { videoStandIn: true })
  const on = (await worker.request('proofs.state', {})) as PanelState
  assert.equal(on.proofs[0].video?.path, join(dir, 'clip.mp4'))
  assert.equal(on.proofs[0].video?.bytes, 9)
  assert.equal(on.preflight?.screencast.ok, true)
  const piece = (await worker.request('proofs.read', { id: 'clip', offset: 0, kind: 'video' })) as { b64: string }
  assert.equal(Buffer.from(piece.b64, 'base64').toString(), 'mp4-bytes')
  await worker.request('debug.config', { videoStandIn: false })
})
