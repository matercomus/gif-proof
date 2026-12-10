// Shared by the proof store and CLI tests: a temp worktree, PNG bytes, and a fake `run` that
// plays ffmpeg, git and orca by writing the files the real commands would.

import { mkdtemp, writeFile, copyFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Run, RunResult } from './types.ts'

/** A PNG signature and IHDR chunk: enough for `pngSize`, not a decodable image. */
export function pngBytes(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 2
  return buf
}

export async function tempRoot(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'gif-proof-test-'))
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

export type Call = { cmd: string; args: string[]; cwd?: string }

export type FakeOptions = {
  /** No ffmpeg on PATH: every ffmpeg call answers 127. */
  noFfmpeg?: boolean
  /** ffmpeg without drawtext: caption calls fail as the real one does. */
  noDrawtext?: boolean
  branch?: string | null
  /** Answer for `orca screenshot`: a PNG path, or an Orca error code. */
  browser?: { path: string } | { error: string }
  /** Answer for `orca plugin shot --window`: write the PNG, or an Orca error code. */
  window?: 'ok' | { error: string }
  /** A fresh browser screenshot per call (wins over `browser`). */
  browserImage?: () => Buffer
  /** The window shot's bytes per call. */
  windowImage?: () => Buffer
  /** Answer for `orca tab current`; null fails it. */
  page?: () => { url: string; title: string } | null
  orcaStatus?: boolean
  worktreeShow?: string | null
  /** Override any call; return undefined to fall through to the defaults. */
  override?: (call: Call) => Promise<RunResult | undefined> | RunResult | undefined
}

const okJson = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ id: 'x', ok: true, result }), stderr: '' })
const errJson = (code: string): RunResult => ({ code: 1, stdout: JSON.stringify({ id: 'x', ok: false, error: { code, message: `${code} happened` } }), stderr: '' })

export function fakeRun(o: FakeOptions = {}): { run: Run; calls: Call[]; of: (cmd: string) => Call[] } {
  const calls: Call[] = []
  const run: Run = async (cmd, args, opts) => {
    const call: Call = { cmd, args: [...args], cwd: opts?.cwd }
    calls.push(call)
    const custom = await o.override?.(call)
    if (custom) return custom
    const at = (p: string) => path.resolve(opts?.cwd ?? '.', p)
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return o.branch === null ? { code: 128, stdout: '', stderr: 'fatal' } : { code: 0, stdout: `${o.branch ?? 'main'}\n`, stderr: '' }
      }
      return { code: 128, stdout: '', stderr: 'fatal: not a git repository' }
    }
    if (cmd === 'ffmpeg') {
      if (o.noFfmpeg) return { code: 127, stdout: '', stderr: 'ffmpeg: command not found' }
      if (args[0] === '-version') return { code: 0, stdout: 'ffmpeg version 7.1-test Copyright\n', stderr: '' }
      if (args.includes('-filters')) {
        const lines = [' .. palettegen        V->V       Find the optimal palette.']
        if (!o.noDrawtext) lines.push(' T. drawtext          V->V       Draw text.')
        return { code: 0, stdout: lines.join('\n'), stderr: '' }
      }
      const vf = args[args.indexOf('-vf') + 1] ?? ''
      if (args.includes('rawvideo')) {
        // Signature: the bytes after the PNG header (see `shot`) mark changed cells.
        const input = await readFile(at(args[args.indexOf('-i') + 1]))
        const sig = Buffer.alloc(96 * 54)
        input.subarray(33, 33 + sig.length).copy(sig)
        await writeFile(at(args[args.length - 1]), sig)
        return { code: 0, stdout: '', stderr: '' }
      }
      if (o.noDrawtext && vf.includes('drawtext')) {
        return { code: 8, stdout: '', stderr: "[AVFilterGraph @ 0x1] No such filter: 'drawtext'\nError opening output files: Filter not found" }
      }
      const output = at(args[args.length - 1])
      const input = args.includes('-i') ? args[args.indexOf('-i') + 1] : null
      if (args.includes('-c:v')) await writeFile(output, pngBytes(20, 10))
      else if (input && !input.includes('%')) await copyFile(at(input), output).catch(() => writeFile(output, pngBytes(8, 8)))
      else await writeFile(output, output.endsWith('.png') ? pngBytes(16, 16) : Buffer.from('GIF89a-fake'))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (cmd === 'orca') {
      if (args[0] === 'status') return o.orcaStatus === false ? { code: 127, stdout: '', stderr: '' } : okJson({ app: { running: true } })
      if (args[0] === 'worktree' && args[1] === 'show') {
        return o.worktreeShow ? okJson({ worktree: { path: o.worktreeShow } }) : errJson('selector_not_found')
      }
      if (args[0] === 'tab' && args[1] === 'current') {
        const p = o.page?.()
        return p ? okJson({ tab: { url: p.url, title: p.title, browserPageId: 'p1' } }) : errJson('browser_no_tab')
      }
      // The worktree's tab is in an isolated profile unless a test says otherwise (see browser-profile.test.ts).
      if (args[0] === 'tab' && args[1] === 'list') {
        const has = o.browserImage || (o.browser && 'path' in o.browser)
        return okJson({ tabs: has ? [{ browserPageId: 'p1', profileId: 'iso-test', profileLabel: 'Test', active: true }] : [] })
      }
      if (args[0] === 'tab' && args[1] === 'profile' && args[2] === 'list') {
        return okJson({ profiles: [{ id: 'default', scope: 'default', label: 'Default' }, { id: 'iso-test', scope: 'isolated', label: 'Test' }] })
      }
      if (args[0] === 'tab' && args[1] === 'profile' && args[2] === 'show') return okJson({ profileId: 'iso-test', profileLabel: 'Test' })
      if (args[0] === 'screenshot' && o.browserImage) {
        const file = path.join(tmpdir(), `fake-shot-${process.pid}-${Math.random().toString(16).slice(2)}.png`)
        await writeFile(file, o.browserImage())
        return okJson({ format: 'png', path: file })
      }
      if (args[0] === 'screenshot') {
        const b = o.browser ?? { error: 'browser_no_tab' }
        return 'error' in b ? errJson(b.error) : okJson({ path: b.path })
      }
      if (args[0] === 'plugin' && args[1] === 'shot') {
        const w = o.window ?? 'ok'
        if (w !== 'ok') return errJson(w.error)
        const out = args[args.indexOf('--out') + 1]
        await writeFile(out, o.windowImage ? o.windowImage() : pngBytes(1600, 1000))
        return okJson({ path: out, width: 1600, height: 1000 })
      }
    }
    return { code: 127, stdout: '', stderr: `${cmd}: not faked` }
  }
  return { run, calls, of: (cmd) => calls.filter((c) => c.cmd === cmd) }
}

/** A fake screenshot whose fake signature differs from a plain one in `changed` cells. */
export function shot(changed = 0, width = 1280, height = 720): Buffer {
  return Buffer.concat([pngBytes(width, height), Buffer.alloc(changed, 0xff)])
}
