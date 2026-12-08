// The panel's pure logic: formatting, error parsing and state -> view.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Frame, Proof, Session } from '../core/types.ts'
import type { PanelState, ProofCard } from '../protocol.ts'
import {
  altText,
  autoplays,
  cardOf,
  errorSentence,
  formatBytes,
  formatClock,
  formatDuration,
  formatRelative,
  joinChunks,
  markdownFor,
  parseError,
  plural,
  proofTitle,
  recordsWindow,
  stoppedText,
  videoOffText,
  viewOf,
  type RecordingView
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
    fps: 0,
    durationMs: 12_000,
    width: 640,
    height: 400,
    bytes: 2048,
    labels: [],
    sessionId: 's',
    video: null
  }
  return { ...p, markdown: '', ...over }
}

function frame(over: Partial<Frame> = {}): Frame {
  return { file: 'frame-001.png', label: null, at: NOW - 2 * MIN, source: 'window', auto: true, ...over }
}

function session(over: Partial<Session> = {}): Session {
  return { id: 's', startedAt: NOW - 3 * MIN, worktree: '/w', branch: 'main', frames: [], recorder: null, pointer: [], video: null, ...over }
}

const RECORDER = { pid: 42, intervalMs: 250, source: 'auto' as const, startedAt: NOW - 3 * MIN, maxFrames: 600, maxSeconds: 600 }

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    workspace: { id: 'w', name: 'My worktree', branch: 'main', path: '/w' },
    unavailable: null,
    preflight: {
      ffmpeg: { ok: true, version: '7.0', drawtext: true, hint: null },
      orca: { ok: true },
      screencast: { ok: false, backend: null, reason: 'Screen recording needs GNOME.' }
    },
    active: null,
    proofs: [],
    changedAt: NOW - 30_000,
    debug: { workspaceId: null, ffmpegBin: null, noClipboard: false, videoStandIn: false },
    recorderLimits: { maxFrames: 600, maxSeconds: 600 },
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
  // The store's wording names CLI flags; the panel replaces it.
  for (const code of ['no_frames', 'session_active', 'capture_failed']) {
    const text = errorSentence({ code, message: 'Run snap --label x, or pass --force / --file <image>.' }, 'Exporting')
    assert.doesNotMatch(text, /--|snap /, code)
  }
  assert.match(errorSentence({ code: 'no_frames', message: '' }, 'Exporting'), /Add frame/)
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
  const g = viewOf(state({ proofs: [proof(), proof({ id: 'p2' })], debug: { workspaceId: 'x', ffmpegBin: null, noClipboard: false, videoStandIn: false } }), NOW)
  assert.deepEqual(g.body, { kind: 'gallery', count: '2 proofs' })
  assert.equal(g.header?.pinned, true)
})

test('ffmpeg missing wins over everything in the record area', () => {
  const v = viewOf(
    state({ preflight: { ffmpeg: { ok: false, version: null, drawtext: false, hint: 'sudo dnf install ffmpeg' }, orca: { ok: true }, screencast: { ok: false, backend: null, reason: 'x' } }, active: session() }),
    NOW
  )
  assert.deepEqual(v.record, { kind: 'ffmpeg-missing', hint: 'sudo dnf install ffmpeg', version: null })
})

test('no drawtext: a caption warning', () => {
  const v = viewOf(state({ preflight: { ffmpeg: { ok: true, version: '7', drawtext: false, hint: null }, orca: { ok: true }, screencast: { ok: false, backend: null, reason: 'x' } } }), NOW)
  assert.match(v.record.kind === 'idle' ? (v.record.captionWarning ?? '') : '', /without captions/)
})

function recording(s: Session): RecordingView {
  const r = viewOf(state({ active: s }), NOW).record
  assert.equal(r.kind, 'recording')
  return r as RecordingView
}

test('formatDuration and formatClock', () => {
  assert.equal(formatDuration(4500), '4.5 s')
  assert.equal(formatDuration(12_000), '12 s')
  assert.equal(formatDuration(65_000), '1 min 5 s')
  assert.equal(formatDuration(600_000), '10 min')
  assert.equal(formatDuration(5_400_000), '1 h 30 min')
  assert.equal(formatClock(7_000), '0:07')
  assert.equal(formatClock(750_000), '12:30')
  assert.equal(formatClock(3_723_000), '1:02:03')
})

test('idle says what Record captures and the limit the worker starts it with', () => {
  const r = viewOf(state(), NOW).record
  assert.equal(r.kind === 'idle' && r.note, "Records this workspace's browser tab, or the Orca window if none. Stops itself after 10 min.")
  const short = viewOf(state({ recorderLimits: { maxFrames: 100, maxSeconds: 90 } }), NOW).record
  assert.match(short.kind === 'idle' ? short.note : '', /Stops itself after 1 min 30 s\.$/)
})

test('recording a browser tab: live banner with source, count, clock, limit from the recorder, newest frame', () => {
  const r = recording(
    session({
      recorder: { ...RECORDER, maxSeconds: 300 },
      frames: [frame({ source: 'browser' }), frame({ source: 'browser', label: 'Settings' }), frame({ source: 'browser' })]
    })
  )
  assert.equal(r.mode, 'live')
  assert.equal(r.title, 'Recording')
  assert.equal(r.detail, 'Browser tab · 3 frames · 3:00 of 5 min')
  assert.equal(r.newest, 'Newest: frame 3, 2 min ago')
  assert.equal(r.ticks, true)
  assert.equal(r.canExport, true)
  const labelled = recording(session({ recorder: RECORDER, frames: [frame({ source: 'browser', label: 'Saved the form' })] }))
  assert.equal(labelled.newest, 'Newest: Saved the form')
})

test('recording the Orca window: a static banner with no count, newest frame or clock', () => {
  const bySetting = recording(session({ recorder: { ...RECORDER, source: 'window' }, frames: [] }))
  const byFrame = recording(session({ recorder: RECORDER, frames: [frame({ source: 'browser' }), frame({ source: 'window' })] }))
  for (const r of [bySetting, byFrame]) {
    assert.equal(r.mode, 'window')
    assert.equal(r.title, 'Recording the Orca window')
    assert.equal(r.detail, null)
    assert.equal(r.newest, null)
    assert.equal(r.ticks, false)
  }
  // Nothing in it depends on time or frame count, so the panel draws the same thing frame after frame.
  const later = viewOf(state({ active: session({ recorder: RECORDER, frames: [frame(), frame(), frame()] }) }), NOW + 5 * MIN).record
  const { frames: _a, canExport: _b, ...still1 } = byFrame
  const { frames: _c, canExport: _d, ...still2 } = later as RecordingView
  assert.deepEqual(still1, still2)
  assert.equal(recordsWindow(session({ recorder: RECORDER, frames: [frame({ source: 'browser' })] })), false)
  assert.equal(recordsWindow(session({ frames: [frame({ source: 'window' })] })), false, 'no recorder running')
})

test('stopped: panel wording per code, then what to do', () => {
  const at = NOW
  assert.equal(stoppedText({ code: 'max_frames', reason: 'reached 600 frames', at }), 'Stopped at the 600-frame limit.')
  assert.equal(stoppedText({ code: 'max_seconds', reason: 'reached 600 s', at }), 'Stopped after 10 min.')
  assert.equal(stoppedText({ code: 'capture_failed', reason: '5 captures in a row failed: x', at }), 'Capture kept failing, so the recorder stopped.')
  assert.equal(stoppedText({ code: 'stopped', reason: 'stopped', at }), 'The recorder was stopped.')
  // A code this panel does not know: the recorder's own reason.
  assert.equal(stoppedText({ code: 'disk_full' as never, reason: 'the disk is full', at }), 'The disk is full.')

  const r = recording(session({ frames: [frame(), frame()], recorderStopped: { code: 'max_seconds', reason: 'reached 600 s', at } }))
  assert.equal(r.mode, 'stopped')
  assert.equal(r.title, 'Recorder stopped')
  assert.equal(r.detail, 'Stopped after 10 min. 2 frames kept. Export what you have, or discard.')
  assert.equal(r.newest, null)
  assert.doesNotMatch(r.title + r.detail, /Paused|reached/)
  const died = recording(session({ frames: [frame()] }))
  assert.equal(died.mode, 'stopped')
  assert.match(died.detail ?? '', /^The recorder is no longer running\. 1 frame kept\./)
})

test('Stop & export needs a frame first, in every mode', () => {
  const sessions = [
    session({ recorder: { ...RECORDER, source: 'browser' } }),
    session({ recorder: { ...RECORDER, source: 'window' } }),
    session({ recorderStopped: { code: 'capture_failed', reason: 'x', at: NOW } }),
    session()
  ]
  assert.deepEqual(
    sessions.map((s) => [recording(s).mode, recording(s).canExport]),
    [
      ['live', false],
      ['window', false],
      ['stopped', false],
      ['manual', false]
    ]
  )
  assert.equal(recording(session({ frames: [frame({ auto: false })] })).canExport, true)
})

test('manual session', () => {
  const r = recording(session({ frames: [frame({ auto: false, label: 'Step 1' })] }))
  assert.equal(r.mode, 'manual')
  assert.equal(r.title, 'Manual session')
  assert.equal(r.detail, '1 frame')
  assert.equal(r.newest, 'Newest: Step 1')
})

test('cardOf: duration instead of a rate, frame count kept, other-branch flag', () => {
  const c = cardOf(proof({ labels: ['Saved'], markdown: '![GIF proof: Saved](x.gif)' }), NOW, 'en-US', 'main')
  assert.equal(c.title, 'Saved')
  assert.equal(c.when, '5 min ago')
  assert.equal(c.nums, '3 frames · 12 s · 2.0 KB · 640×400')
  assert.equal(c.duration, '12 s')
  assert.equal(c.markdown, '![GIF proof: Saved](x.gif)')
  assert.equal(c.aspect, 1.6)
  assert.equal(c.otherBranch, false)
  assert.equal(cardOf(proof({ branch: 'feature/old-idea' }), NOW, undefined, 'main').otherBranch, true)
  assert.equal(cardOf(proof({ branch: null }), NOW, undefined, null).otherBranch, false)
  assert.equal(cardOf(proof({ branch: 'x' }), NOW).otherBranch, false, 'no workspace branch given: no tag')
  // An older proof with a fixed rate and no duration: worked out from the rate.
  assert.equal(cardOf(proof({ fps: 2, durationMs: 0, frameCount: 9 }), NOW).duration, '4.5 s')
  assert.equal(cardOf(proof({ fps: 0, durationMs: 0 }), NOW).nums, '3 frames · 2.0 KB · 640×400')
  assert.equal(cardOf(proof({ width: 0, height: 0 }), NOW).aspect, 16 / 9)
})

test('only the newest proof autoplays', () => {
  const proofs = [proof({ id: 'new' }), proof({ id: 'old' })]
  assert.equal(autoplays(proofs, 'new'), true)
  assert.equal(autoplays(proofs, 'old'), false)
})

test('joinChunks reassembles base64 pieces', () => {
  const bytes = Uint8Array.from({ length: 1000 }, (_, i) => (i * 37) % 256)
  const b64 = Buffer.from(bytes).toString('base64')
  const pieces = [Buffer.from(bytes.subarray(0, 300)).toString('base64'), Buffer.from(bytes.subarray(300)).toString('base64')]
  assert.deepEqual(joinChunks(pieces), bytes)
  assert.deepEqual(joinChunks([b64]), bytes)
})

test('idle offers the video checkbox only when screen recording works, and never says why not', () => {
  const off = viewOf(state(), NOW).record
  assert.equal(off.kind === 'idle' && off.videoOption, false)
  assert.doesNotMatch(JSON.stringify(off), /GNOME/)
  const pf = state().preflight!
  const on = viewOf(state({ preflight: { ...pf, screencast: { ok: true, backend: 'gnome', reason: 'ok' } } }), NOW).record
  assert.equal(on.kind === 'idle' && on.videoOption, true)
  // A preflight from an older store without the field: no checkbox.
  const { screencast: _s, ...old } = pf
  const legacy = viewOf(state({ preflight: old as typeof pf }), NOW).record
  assert.equal(legacy.kind === 'idle' && legacy.videoOption, false)
})

test('recording video: a static banner, whatever the frames and the clock do', () => {
  const video = { backend: 'gnome', pid: 7, file: 'screen.webm', startedAt: NOW - MIN, log: 'screen.log', scale: null } as NonNullable<Session['video']>
  const r = recording(session({ recorder: RECORDER, video, frames: [frame({ source: 'browser' })] }))
  assert.equal(r.mode, 'window')
  assert.equal(r.title, 'Recording video')
  assert.equal(r.detail, null)
  assert.equal(r.newest, null)
  assert.equal(r.ticks, false)
  assert.equal(r.videoOff, null)
  assert.equal(recordsWindow(session({ recorder: RECORDER, video, frames: [frame({ source: 'browser' })] })), true)
  const later = viewOf(state({ active: session({ recorder: RECORDER, video, frames: [frame(), frame()] }) }), NOW + 5 * MIN).record as RecordingView
  assert.deepEqual({ ...r, frames: 0, canExport: false }, { ...later, frames: 0, canExport: false })
})

test('video unavailable: a quiet line, and the session records stills as usual', () => {
  const r = recording(
    session({ recorder: RECORDER, videoUnavailable: 'Screen recording needs GNOME', frames: [frame({ source: 'browser' })] })
  )
  assert.equal(r.mode, 'live')
  assert.equal(r.title, 'Recording')
  assert.equal(r.videoOff, 'Video is off: screen recording needs GNOME.')
  assert.equal(videoOffText('Video could not start: the portal refused.'), 'Video could not start: the portal refused.')
  assert.equal(videoOffText(''), null)
  assert.equal(recording(session({ recorder: RECORDER })).videoOff, null)
})

test('cardOf: a proof with video plays it, shows its length and a video flag', () => {
  const v = { path: '/w/.orca/gif-proofs/proof-1.mp4', bytes: 9000, fps: 30, durationMs: 8_000, width: 640, height: 400 }
  const c = cardOf(proof({ video: v }), NOW, 'en-US', 'main')
  assert.equal(c.video, true)
  assert.equal(c.duration, '8 s')
  assert.equal(cardOf(proof(), NOW).video, false)
  assert.equal(cardOf(proof({ video: { ...v, durationMs: 0 } }), NOW).duration, '12 s', 'no video length: the GIF\'s')
})

test('cardOf: copy names the file finish --out made, which Delete removes too', () => {
  assert.equal(cardOf(proof(), NOW, undefined, 'main').copy, null)
  assert.equal(cardOf(proof({ embedPath: '.gif-proofs/login.gif' }), NOW).copy, null)
  assert.equal(cardOf(proof({ embedPath: '.orca\\gif-proofs\\login.gif' }), NOW).copy, null)
  assert.equal(cardOf(proof({ embedPath: 'docs/proofs/login.gif' }), NOW, undefined, 'main').copy, 'docs/proofs/login.gif')
})
