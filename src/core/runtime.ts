/** Select Orca's CLI without starting the unrelated GNOME screen reader on Linux. */
export function defaultOrcaBin(env: Record<string, string | undefined> = process.env, platform: string = process.platform): string {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND
  if (env.ORCA_DEV_REPO_ROOT) return 'orca-dev'
  if (platform === 'linux' && !env.ORCA_TERMINAL_HANDLE) return 'orca-ide'
  return 'orca'
}
