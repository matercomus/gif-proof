// The panel <-> worker contract, declared once: src/panel/main.ts and src/worker-app.ts both
// read it. Types only, so the panel can import it without loading anything.
import type { Preflight, Proof, ProofErrorCode, Session } from './core/types.ts'

export type WorkspaceInfo = {
  id: string
  name: string
  branch: string | null
  /** Absolute worktree root on this machine. */
  path: string
}

/** Why `PanelState.workspace` is null. */
export type Unavailable =
  | { reason: 'none' }
  /** The workspace lives on another host (`hostId` not `local`/null); proofs are not reachable. */
  | { reason: 'remote'; name: string; hostId: string }

/** A finished proof with what the panel needs beyond the store's record. */
export type ProofCard = Proof & {
  /** The Markdown embed, as the CLI prints it. */
  markdown: string
}

/** Everything the panel draws, for one workspace. */
export type PanelState = {
  /** The target workspace, or null when there is none or it is not on this machine. */
  workspace: WorkspaceInfo | null
  /** Set exactly when `workspace` is null. */
  unavailable: Unavailable | null
  /** Null when there is no workspace. */
  preflight: Preflight | null
  /** The session that is recording there, or null. */
  active: Session | null
  /** Newest first. */
  proofs: ProofCard[]
  /** When the worker last saw the resolved proof directory change (ms), or started watching. */
  changedAt: number
  /**
   * The limits the worker starts the recorder with, so the panel can say how long a recording
   * may run before it starts one. A running session's own limits are in `active.recorder`.
   */
  recorderLimits: RecorderLimits
}

export type RecorderLimits = { maxFrames: number; maxSeconds: number }

/**
 * Codes the panel can get. A worker handler can only pass host error codes through Orca, so
 * every other failure reaches the panel as `action_failed` whose message starts `<code>: `.
 * `parseError` in src/panel/view.ts reads it back.
 */
export type PanelErrorCode =
  | ProofErrorCode
  /** No workspace is focused. */
  | 'no_workspace'
  /** The workspace is on another host. */
  | 'not_local'
  /** `workspaceId` is not in `workspace.list`. */
  | 'unknown_workspace'
  /** `src/core/proof-store.ts` failed to load or to build a store. */
  | 'store_unavailable'

/** Requests take an optional `workspaceId` (from `workspace.list`); default: the focused workspace. */
type Target = { workspaceId?: string }

declare module 'orca' {
  interface PluginRequests {
    /** `fresh` re-runs the ffmpeg check instead of using the cached one (the panel's Check again). */
    'proofs.state': { input: (Target & { fresh?: boolean }) | null; output: PanelState }
    /**
     * One piece of a proof's GIF, or with `kind: 'video'` of its MP4 (`not_found` when it has
     * none), base64. Ask again from `next` until it is null; `bytes` is the file size.
     */
    'proofs.read': {
      input: Target & { id: string; offset: number; kind?: 'gif' | 'video' }
      output: { b64: string; next: number | null; bytes: number }
    }
    /**
     * Starts a session; `auto` (default true) also starts the recorder, which keeps a frame
     * whenever the picture changes. `video` also records the Orca window as true video (needs
     * `auto`; when it cannot, the session says why in `videoUnavailable` and records stills).
     */
    'proofs.start': { input: (Target & { auto?: boolean; video?: boolean }) | null; output: PanelState }
    /** Adds one explicit frame, starting a manual session (no recorder) when none records. */
    'proofs.snap': { input: (Target & { label?: string }) | null; output: PanelState & { warnings: string[] } }
    /** `warnings`: what the user should know about the new proof (the store's `Proof.warnings`). */
    'proofs.finish': { input: (Target & { fps?: number }) | null; output: PanelState & { proofId: string; warnings: string[] } }
    'proofs.cancel': { input: Target | null; output: PanelState }
    'proofs.delete': { input: Target & { id: string }; output: PanelState }
    /** Opens the GIF in an Orca editor tab. */
    'proofs.open': { input: Target & { id: string }; output: { opened: boolean } }
    /** Clipboard fallback for frames that cannot write it themselves. `tool`: the command that worked. */
    'proofs.copy': { input: { text: string }; output: { copied: boolean; tool: string | null } }
  }
  interface PluginPanelEvents {
    /** The proof directory or target workspace changed: fetch state again. */
    'proofs.changed': { reason: string }
  }
}
