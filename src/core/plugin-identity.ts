import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Orca has no worker identity API. A folder passed to `plugin shot` is also
 * interpreted as a development plugin, even for an installed release.
 * Installed releases instead live in plugins/<qualified-key>/<content-hash>:
 * https://github.com/stablyai/orca/blob/main/src/main/plugins/installation/plugin-install.ts
 * Development folders retain their declared publisher, or default to `local`.
 */
export async function resolvePluginKey(
  pluginDir = fileURLToPath(new URL('../../', import.meta.url)),
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const override = env.ORCA_GIF_PROOF_PLUGIN_KEY
  if (override) {
    if (!/^[a-z0-9_-]+\.[a-z0-9-]+$/i.test(override)) {
      throw new Error('ORCA_GIF_PROOF_PLUGIN_KEY must be a qualified plugin key from orca plugin list --json')
    }
    return override
  }
  const manifest: { id: string; publisher?: string } = JSON.parse(
    await readFile(path.join(pluginDir, 'orca-plugin.json'), 'utf8'),
  )
  const ownerDir = path.dirname(pluginDir)
  const installedKey = path.basename(ownerDir)
  if (
    /^[a-f0-9]{64}$/.test(path.basename(pluginDir))
    && path.basename(path.dirname(ownerDir)) === 'plugins'
    && /^[a-z0-9_-]+\.[a-z0-9-]+$/i.test(installedKey)
    && installedKey.endsWith(`.${manifest.id}`)
  ) return installedKey
  return `${manifest.publisher ?? 'local'}.${manifest.id}`
}
