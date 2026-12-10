// Internal to the proof store: the three ways to get a PNG. Each capture writes the PNG to
// `dest` (an absolute path) or returns the reason it could not.

import { copyFile, readFile, rename, rm } from 'node:fs/promises'
import type { Run } from './types.ts'
import { pngSize, stderrTail, toPngArgs } from './ffmpeg.ts'
import { resolvePluginKey } from './plugin-identity.ts'

export type CaptureOutcome = { ok: true } | { ok: false; reason: string; code?: string }

export type CaptureEnv = {
  run: Run
  root: string
  orcaBin: string
  ffmpegBin: string
  pluginKey?: string
  /** The Orca tab to record (`--page`); the worktree's active tab when absent. */
  page?: string
  /** Sample the clock at acquisition, before validation/copy/conversion work. */
  acquired?: () => void
}

export function browserArgs(root: string, page?: string): string[] {
  return ['screenshot', ...(page ? ['--page', page] : []), '--worktree', `path:${root}`, '--json']
}

export function windowArgs(pluginKey: string, out: string): string[] {
  return ['plugin', 'shot', pluginKey, '--window', '--out', out, '--json']
}

type OrcaReply = { ok?: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } }

function parseReply(stdout: string): OrcaReply | null {
  try {
    const value = JSON.parse(stdout) as unknown
    return value && typeof value === 'object' ? (value as OrcaReply) : null
  } catch {
    return null
  }
}

/** Runs an `orca … --json` command and returns its `result`, or why it failed. */
async function orcaCall(env: CaptureEnv, args: string[], timeoutMs: number) {
  const res = await env.run(env.orcaBin, args, { cwd: env.root, timeoutMs })
  if (res.code === 127) return { ok: false as const, reason: `the orca CLI (${env.orcaBin}) was not found`, code: 'orca_missing' }
  const reply = parseReply(res.stdout)
  if (reply?.ok && reply.result) return { ok: true as const, result: reply.result }
  if (reply?.error) {
    const code = reply.error.code ?? 'error'
    return { ok: false as const, reason: `${code}: ${reply.error.message ?? 'no message'}`, code }
  }
  const detail = stderrTail(res.stderr) || stderrTail(res.stdout) || `exit code ${res.code}`
  return { ok: false as const, reason: detail }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to)
  } catch {
    await copyFile(from, to)
    await rm(from, { force: true }).catch(() => {})
  }
}

async function isPng(file: string): Promise<boolean> {
  try {
    return pngSize(await readFile(file)) !== null
  } catch {
    return false
  }
}

/** The worktree's active Orca browser tab, via `orca screenshot`, which saves a PNG and reports its path. */
export async function captureBrowser(env: CaptureEnv, dest: string): Promise<CaptureOutcome> {
  const reply = await orcaCall(env, browserArgs(env.root, env.page), 30_000)
  if (!reply.ok) return reply
  const r = reply.result
  const path = [r.path, r.file, r.screenshotPath, r.filePath].find((v) => typeof v === 'string') as string | undefined
  if (path) {
    env.acquired?.()
    if (!(await isPng(path))) return { ok: false, reason: `orca screenshot wrote ${path}, which is not a PNG` }
    await moveFile(path, dest)
    return { ok: true }
  }
  return { ok: false, reason: `orca screenshot answered without a file path (${Object.keys(r).join(', ') || 'empty result'})` }
}

/** The whole Orca window, via `orca plugin shot <plugin> --window`. Needs the plugin running. */
export async function captureWindow(env: CaptureEnv, dest: string): Promise<CaptureOutcome> {
  const reply = await orcaCall(env, windowArgs(env.pluginKey ?? await resolvePluginKey(), dest), 30_000)
  if (!reply.ok) return reply
  env.acquired?.()
  const path = typeof reply.result.path === 'string' ? reply.result.path : dest
  if (path !== dest) await moveFile(path, dest)
  if (!(await isPng(dest))) return { ok: false, reason: 'orca plugin shot reported success but wrote no PNG' }
  return { ok: true }
}

/** An image the caller made; non-PNG images are converted with ffmpeg. */
export async function captureFile(env: CaptureEnv, file: string, dest: string): Promise<CaptureOutcome> {
  let head: Buffer
  try {
    head = await readFile(file)
  } catch (err) {
    return { ok: false, reason: `cannot read ${file}: ${(err as Error).message}`, code: 'unreadable' }
  }
  env.acquired?.()
  if (pngSize(head)) {
    await copyFile(file, dest)
    return { ok: true }
  }
  const res = await env.run(env.ffmpegBin, toPngArgs(file, dest), { timeoutMs: 60_000 })
  if (res.code === 127) return { ok: false, reason: `${file} is not a PNG and ffmpeg, needed to convert it, was not found`, code: 'ffmpeg_missing' }
  if (res.code !== 0 || !(await isPng(dest))) {
    return { ok: false, reason: `could not convert ${file} to PNG: ${stderrTail(res.stderr) || `exit code ${res.code}`}` }
  }
  return { ok: true }
}
