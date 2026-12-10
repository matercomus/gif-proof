// The contract every caller of the proof store shares: the CLI, the worker and the tests.
// Erasable TypeScript only (no enums, namespaces or parameter properties): Node runs these
// files with built-in type stripping and Orca transpiles them without a build step.

import type { Annotation } from './annotations.ts'
import type {
  locate,
  renderScreencast,
  ScreencastAvailability,
  ScreencastHandle,
  StartOptions as ScreencastStartOptions,
  StopResult,
} from './screencast.ts'

export type RunResult = { code: number; stdout: string; stderr: string }

/**
 * Runs a local command. The one seam of the proof store: real child_process in production,
 * a fake in tests. Never rejects for a non-zero exit; a command that is not installed
 * resolves with code 127.
 */
export type Run = (
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number }
) => Promise<RunResult>

/** Where a frame comes from. `auto` tries `browser`, then `window`. */
export type CaptureSource = 'auto' | 'browser' | 'window' | 'file'

export type Frame = {
  /** `frame-001.png`, relative to the session folder. */
  file: string
  label: string | null
  /** Capture time, ms since epoch. */
  at: number
  /** New stills use the acquisition-response clock; absent in legacy start-clock frames. */
  timing?: 'acquisition'
  /** Video crop verification and cutting use the start of the screenshot request. */
  videoRequestedAt?: number
  source: Exclude<CaptureSource, 'auto'>
  /** True when the recorder took the frame on its own; false for an explicit snap. */
  auto: boolean
}

/** The background process that captures a frame whenever the picture changes. */
export type Recorder = {
  pid: number
  intervalMs: number
  source: CaptureSource
  startedAt: number
  /** It stops on its own at either limit. */
  maxFrames: number
  maxSeconds: number
}

export type Session = {
  /** Applied to automatic and explicit captures before the frames enter the timeline. */
  annotations?: Annotation[]
  captureMode?: 'automatic' | 'video' | 'smooth'
  /**
   * Smooth sessions only (the default): the headless browser the recorder runs and streams.
   * `port` and `chromePid` are null until the browser answers.
   */
  smooth?: SmoothState
  annotationSource?: 'browser' | 'window'
  id: string
  startedAt: number
  /** Absolute worktree root. */
  worktree: string
  branch: string | null
  frames: Frame[]
  /** Non-null only while the recorder process is alive: the session captures on its own. */
  recorder: Recorder | null
  /** Why the recorder stopped on its own (a limit, or captures kept failing); absent while it runs. */
  recorderStopped?: { code: RecorderStopCode; reason: string; at: number }
  /**
   * What the pointer did on the recorded page, oldest first. The recorder fills it for
   * browser captures; `finish` draws a cursor and click marks from it. Empty when the
   * page could not be read (window captures, a page that blocks scripts).
   */
  pointer: PointerEvent[]
  /**
   * Non-null only while a true screen recording runs beside the still frames
   * (`start --video`). The raw recording can show more than the page, so it never leaves
   * the session folder: `finish` cuts the proof from it and deletes it.
   */
  video: VideoRecording | null
  /** Why video was asked for and is not recording; absent when it records or was not asked for. */
  videoUnavailable?: string
  /**
   * Orca stills with `--orca-profile`: the tab gif-proof opened for the recording, which every
   * browser capture targets. Closed at finish or cancel; the profile is deleted when
   * gif-proof made it.
   */
  orcaTab?: { pageId: string; profileId: string; ownsProfile: boolean } | null
  /** Set by `--allow-default-profile`: browser captures may record a tab in a personal profile. */
  allowDefaultProfile?: boolean
}
/** `stopped` is a signal from outside; the other three are the recorder giving up by itself. */
export type VideoRecording = {
  backend: string
  pid: number
  /** The raw recording inside the session folder. */
  file: string
  /** ms since epoch of video time 0. */
  startedAt: number
  /** The recording helper's log beside `file`, which `stop` reads. */
  log: string
  /** The scale the start check found the page at in the recording, a hint for `finish`. */
  scale: number | null
}
export type SmoothState = {
  /** The page opened at start, or null for a blank page. */
  url: string | null
  viewport: { width: number; height: number }
  port: number | null
  chromePid: number | null
  /**
   * The recording browser's profile folder. A named profile (`start --profile <name>`) is set
   * at start and kept; otherwise the recorder makes a fresh temporary one, reports it when
   * the browser answers, and it is deleted when the recorder stops.
   */
  profileDir?: string | null
  /** The `--profile` name, or null for a temporary profile. */
  profile?: string | null
}
export type RecorderStopCode = 'max_frames' | 'max_seconds' | 'capture_failed' | 'stopped'
export type PointerEvent = {
  /** `click` is a press, `input` is typing into a field (x, y are the field's centre). */
  kind: 'move' | 'click' | 'input' | 'scroll'
  /** CSS pixels in the page viewport: the same space as a browser frame's pixels. */
  x: number
  y: number
  /** ms since epoch, same clock as `Frame.at`. */
  at: number
  /** Viewport size when it happened, to scale onto a frame of another size. */
  viewport: { width: number; height: number }
}

export type Proof = {
  /** The GIF file name without `.gif`; unique in the worktree. */
  id: string
  /** Absolute path of the GIF. */
  path: string
  /** Path Markdown should embed, relative to the worktree root. */
  embedPath: string
  createdAt: number
  /** Absolute worktree root, and its folder name for display. */
  worktree: string
  worktreeName: string
  branch: string | null
  frameCount: number
  /** The fixed rate when `finish` was given one; 0 for real timing. */
  fps: number
  /** How long the GIF plays, in ms. */
  durationMs: number
  /**
   * Only on the proof `finish` returns: what the user should know, e.g. captions skipped for
   * lack of drawtext, or a GIF over 10 MB (GitHub's image limit).
   */
  warnings?: string[]
  width: number
  height: number
  bytes: number
  /** Step labels in frame order; frames without a label are left out. */
  labels: string[]
  sessionId: string
  /**
   * The same proof as a real video (30 frames a second), when it was recorded with
   * `start --video` and the page was found in the recording; otherwise null. The GIF is
   * then cut from this video.
   */
  video: ProofVideo | null
}

export type ProofVideo = {
  /** Absolute path of the MP4, beside the GIF. */
  path: string
  bytes: number
  fps: number
  durationMs: number
  width: number
  height: number
}
export type Preflight = {
  /** True screen recording: available on GNOME today. `reason` is one sentence either way. */
  screencast: { ok: boolean; backend: string | null; reason: string }
  ffmpeg: {
    ok: boolean
    version: string | null
    /** Whether the `drawtext` filter exists, which captions need. */
    drawtext: boolean
    /** Install instructions for this platform; null when `ok`. */
    hint: string | null
  }
  /** Whether the `orca` CLI answers, which browser and window captures need. */
  orca: { ok: boolean }
}

export type ProofErrorCode =
  | 'no_session'
  | 'session_active'
  | 'ffmpeg_missing'
  | 'capture_failed'
  | 'no_frames'
  | 'not_found'
  | 'invalid'
  | 'encode_failed'

export type StartOptions = {
  annotations?: Annotation[]
  /** Discard a session that is still recording instead of failing with `session_active`. */
  force?: boolean
  /**
   * Start the recorder: a detached process that captures a frame whenever the picture
   * changes, until `finish`, `cancel` or a limit. Default false in the store; the CLI and
   * the worker pass true unless asked for a manual session.
   */
  auto?: boolean
  /**
   * Also record the screen as real video, for animations. Needs `auto`. When recording is
   * not available, or Orca is not the window in front, the session records stills only and
   * says why in `Session.videoUnavailable`; it never fails the start. Default false.
   */
  video?: boolean
  /**
   * Smooth recording (the CLI's default): a headless browser streamed at up to 30 frames a
   * second, driven with `act`. Needs `auto`. `url` is opened first. When no Chrome is found,
   * start fails with `invalid` and says so.
   */
  smooth?: { url?: string | null; profile?: string | null }
  /**
   * Orca stills: open the recording's own tab at `url` in an Orca profile, `new` for a fresh
   * isolated one deleted at the end, or the id of an isolated profile to keep.
   */
  orcaProfile?: { profile: string; url?: string | null }
  /**
   * Allow the recording to use the person's own browser profile: Orca's Default or an
   * imported profile, or a named profile inside their browser's folder. Default false.
   */
  allowDefaultProfile?: boolean
  /** Recorder settings. Defaults: 250 ms (minimum 100), `auto`, 600 frames, 600 s. */
  intervalMs?: number
  source?: CaptureSource
  maxFrames?: number
  maxSeconds?: number
}

export type SnapOptions = {
  annotations?: Annotation[]
  label?: string
  source?: CaptureSource
  /** Image to copy for `source: 'file'`; giving it implies that source. */
  file?: string
  /** Start a session when none is recording instead of failing with `no_session`. */
  autoStart?: boolean
}

export type SnapResult = { session: Session; frame: Frame; warnings: string[] }

/** One recorder tick. `frame` is null when the picture did not change, so nothing was kept. */
export type AutoSnapResult = { session: Session; frame: Frame | null; warnings: string[] }

export type FinishOptions = {
  /**
   * Fixed frames per second, 0.1 to 30: every frame is shown equally long, no cursor.
   * Absent (the default): real timing. Each frame is shown as long as it was on screen,
   * idle stretches are cut to `maxHoldMs`, and the cursor is drawn from `Session.pointer`.
   */
  fps?: number
  /** Real timing only: the longest any frame is held. Default 1500. */
  maxHoldMs?: number
  /** Real timing only: draw the cursor and click marks. Default true. */
  cursor?: boolean
  /** Scale the GIF down to this width when frames are wider. Default 960. */
  maxWidth?: number
  /**
   * GIF name inside the resolved proof directory (`.gif` added when missing). A value with a folder
   * part also copies the GIF there, and `embedPath` then points at the copy.
   */
  out?: string
  /** Keep the raw PNG frames. Default false. */
  keepFrames?: boolean
}

export type ProofStoreOptions = {
  /** Absolute project root; proofs use `.gif-proofs/`, or existing `.orca/gif-proofs/`. */
  root: string
  /**
   * Every session may record an Orca tab in a personal profile, as `allowDefaultProfile` on
   * start. For the Orca panel, which a person drives; agents use the CLI, which keeps the check.
   */
  allowDefaultProfile?: boolean
  run?: Run
  now?: () => number
  /** Commands to call. Orca uses its session CLI or the platform's installed command. */
  ffmpegBin?: string
  orcaBin?: string
  gitBin?: string
  /** Override the window capture plugin key; defaults to this installation's identity. */
  pluginKey?: string
  /** Internal detached-recorder selector; keeps that process attached to its session's store. */
  recorderSessionId?: string
  /**
   * Starts the detached recorder process for a session and answers its pid. Default: spawns
   * `bin/gif-proof record --session <id>` detached. Tests inject a fake.
   */
  spawnRecorder?: (session: Session, settings: Omit<Recorder, 'pid' | 'startedAt'>) => number
  /** Whether a pid is alive, and how to stop it. Defaults use `process.kill`. */
  isAlive?: (pid: number) => boolean
  stopProcess?: (pid: number) => Promise<void>
  /** Verifies the detached recorder command, session and project against Linux procfs. */
  isRecorderProcess?: (pid: number, sessionId: string, root: string) => Promise<boolean>
  /**
   * Whether a live pid is still the screen recording helper, before it is signalled. Default:
   * `/proc/<pid>/cmdline` names gnome-screencast.js on Linux; true elsewhere.
   */
  isScreencastHelper?: (pid: number) => Promise<boolean>
  /**
   * The true screen recording (`start --video`). Defaults: the functions of `screencast.ts`
   * (GNOME). Tests inject fakes; any function left out uses the default.
   */
  screencast?: Partial<ScreencastFns>
}

/** The `screencast.ts` functions the store calls, so tests can replace them. */
export type ScreencastFns = {
  detect: (run: Run) => Promise<ScreencastAvailability>
  start: (o: ScreencastStartOptions) => Promise<ScreencastHandle>
  stop: (h: ScreencastHandle) => Promise<StopResult>
  locate: typeof locate
  render: typeof renderScreencast
}

export interface ProofStore {
  readonly root: string
  /** Resolved storage directory: new `.gif-proofs/` or existing `.orca/gif-proofs/`. */
  readonly dir: string
  preflight(): Promise<Preflight>
  start(opts?: StartOptions): Promise<Session>
  snap(opts?: SnapOptions): Promise<SnapResult>
  /**
   * What the recorder calls on each tick: captures, and keeps the frame only when it differs
   * visibly from the last kept frame. Labels a browser frame with the page title when the
   * page changed. `no_session` when nothing records.
   */
  autoSnap(opts?: { source?: CaptureSource }): Promise<AutoSnapResult>
  /** Stops the recorder first, when one runs, so no frame arrives while the GIF is built. */
  finish(opts?: FinishOptions): Promise<Proof>
  /** Stops the recorder, drops the session and its frames. No error when none records. */
  cancel(): Promise<void>
  /** The session that is recording, or null. */
  active(): Promise<Session | null>
  /** Finished proofs, newest first. */
  list(): Promise<Proof[]>
  /** Deletes a proof's GIF, sidecar and copy. `not_found` when the id is unknown. */
  remove(id: string): Promise<void>
}
