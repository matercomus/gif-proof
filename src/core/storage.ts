import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { DEFAULT_PROOF_DIR, LEGACY_PROOF_DIR } from './proof-paths.ts'

/**
 * Preserve existing sessions and history in place; new projects use neutral storage.
 * This synchronous lookup serves the existing synchronous store constructor and watcher.
 * An active session wins; otherwise legacy wins when both directories exist. Histories
 * are never merged or moved. A detached recorder can select its own session explicitly.
 */
export function resolveProofDir(root: string, recorderSessionId?: string): string {
  const legacy = path.join(root, LEGACY_PROOF_DIR)
  const neutral = path.join(root, DEFAULT_PROOF_DIR)
  const candidates = [legacy, neutral]
  const safeId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
  if (safeId(recorderSessionId)) {
    const recorded = candidates.find(dir => existsSync(path.join(dir, recorderSessionId, 'session.json')))
    if (recorded) return recorded
  }
  for (const dir of candidates) {
    try {
      const active: { sessionId?: unknown } = JSON.parse(readFileSync(path.join(dir, 'active.json'), 'utf8'))
      if (safeId(active?.sessionId) && existsSync(path.join(dir, active.sessionId, 'session.json'))) return dir
    } catch {}
  }
  return existsSync(legacy) ? legacy : neutral
}
