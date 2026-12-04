// The panel's pure logic: formatting, error parsing and state -> view.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Frame, Proof, Session } from '../core/types.ts'
import type { PanelState, ProofCard } from '../protocol.ts'
import {
  altText,
  cardOf,
  errorSentence,
  formatBytes,
  formatRelative,
  joinChunks,
  markdownFor,
  parseError,
  plural,
  proofTitle,
  viewOf
} from './view.ts'

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0)
const MIN = 60_000

function proof(over: Partial<ProofCard> = {}): ProofCard {
  const p: Proof = {
    id: 'proof-1',
    path: '/w/.orca/gif-proofs/proof-1.gif',
    embedPath: '.orca/gif-proofs/proof-1.gif',
    createdAt: NOW - 5 * MIN,
    worktree: '/w',
    worktreeName: 'w',
    branch: 'main',
    frameCount: 3,
    fps: 2,
    width: 640,
    height: 400,
    bytes: 2048,
    labels: [],
    sessionId: 's'
  }
  return { ...p, markdown: '', ...over }
}

function frame(over: Partial<Frame> = {}): Frame {
  return { file: 'frame-001.png', label: null, at: NOW - 2 * MIN, source: 'window', captioned: true, auto: true, ...over }
}

function session(over: Partial<Session> = {}): Session {
  return { id: 's', startedAt: NOW - 3 * MIN, worktree: '/w', branch: 'main', frames: [], recorder: null, ...over }
}

const RECORDER = { pid: 42, intervalMs: 1000, source: 'auto' as const, startedAt: NOW - 3 * MIN, maxFrames: 120, maxSeconds: 600 }

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    workspace: { id: 'w', name: 'My worktree', branch: 'main', path: '/w' },
    unavailable: null,
    preflight: { ffmpeg: { ok: true, version: '7.0', drawtext: true, hint: null }, orca: { ok: true } },
    active: null,
    proofs: [],
    changedAt: NOW - 30_000,
    debug: { workspaceId: null, ffmpegBin: null },
    ...over
  }
}

test('formatBytes', () => {
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(200 * 1024), '200 KB')
  assert.equal(formatBytes(3.5 * 1024 * 1024), '3.5 MB')
  assert.equal(formatBytes(-1), '—')
})

test('formatRelative', () => {
  assert.equal(formatRelative(NOW - 10_000, NOW), 'just now')
  assert.equal(formatRelative(NOW - 5 * MIN, NOW), '5 min ago')
  assert.equal(formatRelative(NOW - 3 * 60 * MIN, NOW), '3 h ago')
  assert.equal(formatRelative(NOW - 24 * 60 * MIN, NOW), 'yesterday')
  assert.equal(formatRelative(NOW - 4 * 24 * 60 * MIN, NOW), '4 days ago')
  assert.match(formatRelative(NOW - 30 * 24 * 60 * MIN, NOW, 'en-US'), /Nov 4/)
})

test('plural', () => {
  assert.equal(plural(1, 'frame'), '1 frame')
  assert.equal(plural(0, 'frame'), '0 frames')
})

test('markdown, title and alt text', () => {
  assert.equal(markdownFor(proof({ markdown: '![GIF proof: x](a.gif)' })), '![GIF proof: x](a.gif)')
  assert.equal(markdownFor(proof({ labels: ['Open [it]', 'Save'] })), '![Open it → Save](.orca/gif-proofs/proof-1.gif)')
  assert.equal(proofTitle(proof()), 'proof-1.gif')
  assert.equal(proofTitle(proof({ labels: ['Saved'] })), 'Saved')
  assert.equal(altText(proof({ labels: ['A', 'B'] })), 'GIF proof, 3 frames: A, then B')
})

test('parseError reads the worker code back out of the message', () => {
  assert.deepEqual(parseError(new Error('not_found: No proof named x')), { code: 'not_found', message: 'No proof named x' })
  // Orca may prefix the message; the code is still found.
  assert.deepEqual(parseError(Object.assign(new Error('Action failed: ffmpeg_missing: Install it.'), { code: 'action_failed' })), {
    code: 'ffmpeg_missing',
    message: 'Install it.'
  })
  assert.deepEqual(parseError(Object.assign(new Error('slow'), { code: 'timeout' })), { code: 'timeout', message: 'slow' })
  assert.deepEqual(parseError('weird'), { code: 'action_failed', message: 'weird' })
})

test('errorSentence', () => {
  assert.equal(errorSentence({ code: 'timeout', message: '' }, 'Exporting the GIF'), 'Exporting the GIF took too long. Try again.')
  assert.match(errorSentence({ code: 'unavailable', message: '' }, 'Loading proofs'), /worker is not running, so loading proofs failed/)
  assert.equal(errorSentence({ code: 'not_found', message: 'Gone' }, 'Deleting'), 'Gone.')
})

test('no workspace, and a remote one', () => {
  const none = viewOf(state({ workspace: null, unavailable: { reason: 'none' } }), NOW)
  assert.equal(none.header, null)
  assert.equal(none.record.kind, 'hidden')
  assert.deepEqual(none.body.kind === 'no-workspace' && none.body.title, 'No workspace focused')
  const remote = viewOf(state({ workspace: null, unavailable: { reason: 'remote', name: 'Box', hostId: 'ssh:b' } }), NOW)
  assert.deepEqual(remote.body.kind === 'no-workspace' && remote.body.title, 'Box is on another machine')
})

test('idle: empty or a gallery, with header and pin', () => {
  const v = viewOf(state(), NOW)
  assert.equal(v.record.kind, 'idle')
  assert.equal(v.body.kind, 'empty')
  assert.equal(v.header?.updated, 'Updated just now')
  assert.equal(v.header?.pinned, false)
  const g = viewOf(state({ proofs: [proof(), proof({ id: 'p2' })], debug: { workspaceId: 'x', ffmpegBin: null } }), NOW)
  assert.deepEqual(g.body, { kind: 'gallery', count: '2 proofs' })
  assert.equal(g.header?.pinned, true)
})

test('ffmpeg missing wins over everything in the record area', () => {
  const v = viewOf(
    state({ preflight: { ffmpeg: { ok: false, version: null, drawtext: false, hint: 'sudo dnf install ffmpeg' }, orca: { ok: true } }, active: session() }),
    NOW
  )
  assert.deepEqual(v.record, { kind: 'ffmpeg-missing', hint: 'sudo dnf install ffmpeg', version: null })
})

test('no drawtext: a caption warning', () => {
  const v = viewOf(state({ preflight: { ffmpeg: { ok: true, version: '7', drawtext: false, hint: null }, orca: { ok: true } } }), NOW)
  assert.match(v.record.kind === 'idle' ? (v.record.captionWarning ?? '') : '', /without captions/)
})

test('recording live: the recorder runs, newest frame by label or time', () => {
  const live = viewOf(state({ active: session({ recorder: RECORDER, frames: [frame(), frame({ label: 'Settings' }), frame()] }) }), NOW)
  assert.equal(live.record.kind, 'recording')
  if (live.record.kind !== 'recording') return
  assert.equal(live.record.mode, 'live')
  assert.equal(live.record.title, 'Recording')
  assert.equal(live.record.count, '3 frames')
  assert.equal(live.record.newest, 'Newest: frame 3, 2 min ago')
  const labelled = viewOf(state({ active: session({ recorder: RECORDER, frames: [frame({ label: 'Saved the form' })] }) }), NOW)
  assert.equal(labelled.record.kind === 'recording' && labelled.record.newest, 'Newest: Saved the form')
  const fresh = viewOf(state({ active: session({ recorder: RECORDER }) }), NOW)
  assert.equal(fresh.record.kind === 'recording' && fresh.record.count, 'No frames yet')
  assert.equal(fresh.record.kind === 'recording' && fresh.record.newest, null)
})

test('paused: the recorder stopped after taking frames; manual: it never ran', () => {
  const paused = viewOf(state({ active: session({ frames: [frame(), frame()] }) }), NOW)
  assert.equal(paused.record.kind === 'recording' && paused.record.mode, 'paused')
  assert.equal(paused.record.kind === 'recording' && paused.record.title, 'Paused: the recorder stopped')
  const limit = viewOf(state({ active: session({ recorderStopped: { reason: 'Reached 120 frames', at: NOW } }) }), NOW)
  assert.equal(limit.record.kind === 'recording' && limit.record.mode, 'paused')
  assert.equal(limit.record.kind === 'recording' && limit.record.stoppedReason, 'Reached 120 frames')
  const manual = viewOf(state({ active: session({ frames: [frame({ auto: false, label: 'Step 1' })] }) }), NOW)
  assert.equal(manual.record.kind === 'recording' && manual.record.mode, 'manual')
  assert.equal(manual.record.kind === 'recording' && manual.record.title, 'Manual session')
  assert.equal(manual.record.kind === 'recording' && manual.record.count, '1 frame')
})

test('cardOf', () => {
  const c = cardOf(proof({ labels: ['Saved'], markdown: '![GIF proof: Saved](x.gif)' }), NOW, 'en-US')
  assert.equal(c.title, 'Saved')
  assert.equal(c.when, '5 min ago')
  assert.equal(c.frames, '3 frames')
  assert.equal(c.size, '2.0 KB')
  assert.equal(c.dims, '640×400')
  assert.equal(c.markdown, '![GIF proof: Saved](x.gif)')
  assert.equal(c.aspect, 1.6)
  assert.equal(cardOf(proof({ width: 0, height: 0 }), NOW).aspect, 16 / 9)
})

test('joinChunks reassembles base64 pieces', () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) % 256)
  const b64 = Buffer.from(bytes).toString('base64')
  const pieces = [Buffer.from(bytes.subarray(0, 300)).toString('base64'), Buffer.from(bytes.subarray(300)).toString('base64')]
  assert.deepEqual(joinChunks(pieces), bytes)
  assert.deepEqual(joinChunks([b64]), bytes)
})
