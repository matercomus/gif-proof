/** Root-relative storage paths, shared with the browser panel. */
export const DEFAULT_PROOF_DIR = '.gif-proofs'
export const LEGACY_PROOF_DIR = '.orca/gif-proofs'

/** Internal embeds are not additional exported copies, in either storage layout. */
export function isInternalProofPath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/').replace(/^(\.\/)+/, '')
  return [DEFAULT_PROOF_DIR, LEGACY_PROOF_DIR].some(dir => normalized.startsWith(`${dir}/`))
}
