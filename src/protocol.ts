// The panel <-> worker contract, declared once: src/panel.ts and src/worker.ts both read it.
import type { Preflight, Proof, Session } from './core/types.ts'

export type WorkspaceInfo = {
  id: string
  name: string
  branch: string | null
  path: string
}

/** Everything the panel draws, for one workspace. */
export type PanelState = {
  /** The focused workspace, or null when Orca shows none or it is not on this machine. */
  workspace: WorkspaceInfo | null
  preflight: Preflight
  /** The session that is recording there, or null. */
  active: Session | null
  /** Newest first. */
  proofs: Proof[]
}

/** Requests take an optional `workspaceId` (from `workspace.list`); default: the focused one. */
type Target = { workspaceId?: string }

declare module 'orca' {
  interface PluginRequests {
    'proofs.state': { input: Target | null; output: PanelState }
    /** One piece of a GIF, base64. Ask again from `next` until it is null. */
    'proofs.read': {
      input: Target & { id: string; offset: number }
      output: { b64: string; next: number | null; bytes: number }
    }
    'proofs.start': { input: Target | null; output: PanelState }
    /** Captures a frame, starting a session when none records. */
    'proofs.snap': { input: (Target & { label?: string }) | null; output: PanelState & { warnings: string[] } }
    'proofs.finish': { input: (Target & { fps?: number }) | null; output: PanelState & { proofId: string } }
    'proofs.cancel': { input: Target | null; output: PanelState }
    'proofs.delete': { input: Target & { id: string }; output: PanelState }
    /** Opens the GIF in an Orca editor tab. */
    'proofs.open': { input: Target & { id: string }; output: { opened: boolean } }
    /** Clipboard fallback for frames that may not write it themselves. */
    'proofs.copy': { input: { text: string }; output: { copied: boolean } }
    /**
     * Development driver (`orca plugin dev request . debug.press`): asks the open panel to
     * click one of its own controls, and answers what the panel reports back.
     */
    'debug.press': {
      input: { control: string; proofId?: string; timeoutMs?: number }
      output: { ok: boolean; detail: string; panels: number }
    }
    /** The panel's answer to a `debug.press` post. */
    'debug.result': { input: { nonce: string; ok: boolean; detail: string }; output: { ok: true } }
  }
  interface PluginPanelEvents {
    /** Something under `.orca/gif-proofs/` or the focused workspace changed: fetch state again. */
    'proofs.changed': { reason: string }
    'debug.press': { nonce: string; control: string; proofId?: string }
  }
}
