// The contract every caller of the proof store shares: the CLI, the worker and the tests.
// Erasable TypeScript only (no enums, namespaces or parameter properties): Node runs these
// files with built-in type stripping and Orca transpiles them without a build step.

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
  source: Exclude<CaptureSource, 'auto'>
  /** Whether the caption bar was drawn on the PNG. */
  captioned: boolean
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
  id: string
  startedAt: number
  /** Absolute worktree root. */
  worktree: string
  branch: string | null
  frames: Frame[]
  /** Non-null only while the recorder process is alive: the session captures on its own. */
  recorder: Recorder | null
  /** Why the recorder stopped on its own (a limit, or captures kept failing); absent while it runs. */
  recorderStopped?: { reason: string; at: number }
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
  fps: number
  width: number
  height: number
  bytes: number
  /** Step labels in frame order; frames without a label are left out. */
  labels: string[]
  sessionId: string
}

export type Preflight = {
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
  /** Discard a session that is still recording instead of failing with `session_active`. */
  force?: boolean
  /**
   * Start the recorder: a detached process that captures a frame whenever the picture
   * changes, until `finish`, `cancel` or a limit. Default false in the store; the CLI and
   * the worker pass true unless asked for a manual session.
   */
  auto?: boolean
  /** Recorder settings. Defaults: 1000 ms (minimum 250), `auto`, 120 frames, 600 s. */
  intervalMs?: number
  source?: CaptureSource
  maxFrames?: number
  maxSeconds?: number
}

export type SnapOptions = {
  label?: string
  source?: CaptureSource
  /** Image to copy for `source: 'file'`; giving it implies that source. */
  file?: string
  /** Draw the caption bar. Default true; skipped with a warning when drawtext is missing. */
  caption?: boolean
  /** Start a session when none is recording instead of failing with `no_session`. */
  autoStart?: boolean
}

export type SnapResult = { session: Session; frame: Frame; warnings: string[] }

/** One recorder tick. `frame` is null when the picture did not change, so nothing was kept. */
export type AutoSnapResult = { session: Session; frame: Frame | null; warnings: string[] }

export type FinishOptions = {
  /** Frames per second, 0.1 to 30. Default 2. */
  fps?: number
  /**
   * GIF name inside `.orca/gif-proofs/` (`.gif` added when missing). A value with a folder
   * part also copies the GIF there, and `embedPath` then points at the copy.
   */
  out?: string
  /** Keep the raw PNG frames. Default false. */
  keepFrames?: boolean
}

export type ProofStoreOptions = {
  /** Absolute worktree root; proofs live in `<root>/.orca/gif-proofs/`. */
  root: string
  run?: Run
  now?: () => number
  /** Commands to call. Defaults: `ffmpeg`, `$ORCA_CLI_COMMAND` or `orca`, `git`. */
  ffmpegBin?: string
  orcaBin?: string
  gitBin?: string
  /** Plugin key `window` captures shoot through. Default `local.agent-gif-proof`. */
  pluginKey?: string
  /**
   * Starts the detached recorder process for a session and answers its pid. Default: spawns
   * `bin/orca-gif-proof record --session <id>` detached. Tests inject a fake.
   */
  spawnRecorder?: (session: Session, settings: Omit<Recorder, 'pid' | 'startedAt'>) => number
  /** Whether a pid is alive, and how to stop it. Defaults use `process.kill`. */
  isAlive?: (pid: number) => boolean
  stopProcess?: (pid: number) => Promise<void>
}

export interface ProofStore {
  readonly root: string
  /** `<root>/.orca/gif-proofs`. */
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
