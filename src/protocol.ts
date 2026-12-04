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

/** Development overrides held in the worker's memory (reset by a worker restart). */
export type DebugConfig = {
  /** ffmpeg command the store calls instead of `ffmpeg`; a missing one shows the ffmpeg-missing state. */
  ffmpegBin: string | null
  /** Workspace id used instead of the focused one; `debug:none` and `debug:remote` stand in for those states. */
  workspaceId: string | null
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
  /** When the worker last saw `.orca/gif-proofs/` change (ms), or when it started watching. */
  changedAt: number
  debug: DebugConfig
}

/**
 * Codes the panel can get. A worker handler can only pass host error codes through Orca, so
 * every other failure reaches the panel as `action_failed` whose message starts `<code>: `.
 * `parseError` in src/panel/view.ts reads it back.
 */
export type PanelErrorCode =
  | ProofErrorCode
  /** No workspace is focused or pinned. */
  | 'no_workspace'
  /** The workspace is on another host. */
  | 'not_local'
  /** `workspaceId` is not in `workspace.list`. */
  | 'unknown_workspace'
  /** `src/core/proof-store.ts` failed to load or to build a store. */
  | 'store_unavailable'
  /** `debug.press`: no panel answered. */
  | 'no_panel'

/** Requests take an optional `workspaceId` (from `workspace.list`); default: the pinned, else the focused one. */
type Target = { workspaceId?: string }

declare module 'orca' {
  interface PluginRequests {
    'proofs.state': { input: Target | null; output: PanelState }
    /** One piece of a GIF, base64. Ask again from `next` until it is null; `bytes` is the file size. */
    'proofs.read': {
      input: Target & { id: string; offset: number }
      output: { b64: string; next: number | null; bytes: number }
    }
    /** Starts a session; `auto` (default true) also starts the recorder, which keeps a frame whenever the picture changes. */
    'proofs.start': { input: (Target & { auto?: boolean }) | null; output: PanelState }
    /** Adds one explicit frame, starting a manual session (no recorder) when none records. */
    'proofs.snap': { input: (Target & { label?: string }) | null; output: PanelState & { warnings: string[] } }
    'proofs.finish': { input: (Target & { fps?: number }) | null; output: PanelState & { proofId: string } }
    'proofs.cancel': { input: Target | null; output: PanelState }
    'proofs.delete': { input: Target & { id: string }; output: PanelState }
    /** Opens the GIF in an Orca editor tab. */
    'proofs.open': { input: Target & { id: string }; output: { opened: boolean } }
    /** Clipboard fallback for frames that cannot write it themselves. `tool`: the command that worked. */
    'proofs.copy': { input: { text: string }; output: { copied: boolean; tool: string | null } }
    /**
     * Development overrides. Fields given replace the current value (`null` clears); answers
     * the overrides now in force and posts `proofs.changed`.
     */
    'debug.config': { input: Partial<DebugConfig> | null; output: DebugConfig }
    /**
     * Development driver (`orca plugin dev request . debug.press`): asks the open panel to
     * click one of its own controls (`data-control`, plus `data-proof-id` for card controls),
     * waits for the request it caused to settle, and answers what the panel reports back.
     * Controls: `record`, `stop-export`, `add-frame` (with `label`), `discard`, `discard-confirm`, `discard-cancel`,
     * `recheck`, `retry`; cards: `copy`, `open`, `delete`, `delete-confirm`, `delete-cancel`, `play`, `pause`.
     * `label` fills the extra-frame label field first. `control: "top"` only scrolls the panel up.
     */
    'debug.press': {
      input: { control: string; proofId?: string; label?: string; timeoutMs?: number }
      output: { ok: boolean; detail: string; panels: number }
    }
    /** A panel asks to act on a `debug.press`; only the first panel gets `go: true`. */
    'debug.claim': { input: { nonce: string }; output: { go: boolean } }
    /** The panel's answer to a `debug.press` post. */
    'debug.result': { input: { nonce: string; ok: boolean; detail: string }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    /** Something under `.orca/gif-proofs/` or the target workspace changed: fetch state again. */
    'proofs.changed': { reason: string }
    'debug.press': { nonce: string; control: string; proofId?: string; label?: string }
  }
}
