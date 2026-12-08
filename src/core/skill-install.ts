import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

export type InstallSkillOptions = {
  scope: 'worktree' | 'user'
  root: string
  pluginDir: string
  home?: string
}

function skillTargets(opts: InstallSkillOptions) {
  const base = opts.scope === 'worktree' ? opts.root : (opts.home ?? homedir())
  return ['.claude', '.agents'].map((directory) =>
    resolve(base, directory, 'skills', 'gif-proof'),
  )
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function setCliPath(markdown: string, cliPath: string): string {
  // Node also works on Windows, where an extensionless shebang is not executable.
  const quoted = process.platform === 'win32'
    ? "'" + cliPath.replaceAll("'", "''") + "'"
    : "'" + cliPath.replaceAll("'", "'\\''") + "'"
  const instruction = 'Run the CLI as `node ' + quoted
    + '`; the examples below shorten it to `orca-gif-proof`.'
  const marker = /^<!-- cli-path -->[^\r\n]*/m
  if (marker.test(markdown)) {
    return markdown.replace(marker, () => instruction)
  }

  const frontmatter = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?^---[ \t]*(?:\r?\n|$)/m.exec(markdown)
  const insertAt = frontmatter?.index === 0 ? frontmatter[0].length : 0
  const newline = /\r?\n/.exec(markdown)?.[0] ?? '\n'
  const prefix = markdown.slice(0, insertAt)
  const separator = prefix && !prefix.endsWith('\n') ? newline : ''
  return prefix + separator + instruction + newline + markdown.slice(insertAt)
}

export async function installSkill(opts: InstallSkillOptions): Promise<{ written: string[] }> {
  const source = resolve(opts.pluginDir, 'skills', 'gif-proof')
  const entries = await readdir(source, { recursive: true, withFileTypes: true }).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT') || hasErrorCode(error, 'ENOTDIR')) {
      throw new Error(`GIF proof skill source folder is missing: ${source}`, { cause: error })
    }
    throw error
  })

  const skillFile = join(source, 'SKILL.md')
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  if (!files.includes(skillFile)) {
    throw new Error(`GIF proof skill source is missing SKILL.md: ${skillFile}`)
  }
  const markdown = await readFile(skillFile, 'utf8')
  const installedMarkdown = setCliPath(markdown, resolve(opts.pluginDir, 'bin', 'orca-gif-proof'))

  const written: string[] = []
  for (const target of skillTargets(opts)) {
    for (const file of files) {
      const destination = join(target, relative(source, file))
      await mkdir(dirname(destination), { recursive: true })
      if (file === skillFile) {
        await writeFile(destination, installedMarkdown)
      } else {
        await copyFile(file, destination)
      }
      written.push(destination)
    }
  }
  return { written: written.sort() }
}

export async function uninstallSkill(opts: InstallSkillOptions): Promise<{ removed: string[] }> {
  const removed: string[] = []
  for (const target of skillTargets(opts)) {
    try {
      await rm(target, { recursive: true })
      removed.push(target)
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
    }
  }
  return { removed: removed.sort() }
}
