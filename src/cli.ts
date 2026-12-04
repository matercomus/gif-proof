// orca-gif-proof: record GIF proofs from an agent's terminal. Argument parsing and output only;
// the work happens in the proof store.

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CaptureSource, Proof, ProofStoreOptions, Run, Session } from './core/types.ts'
import { createProofStore, ProofError, proofMarkdown, realRun, resolveRoot } from './core/proof-store.ts'
import { recordLoop, type RecordExit, type RecordLoopOptions } from './core/recorder.ts'

export type CliIo = {
  stdout: (text: string) => void
  stderr: (text: string) => void
  cwd: string
  env: Record<string, string | undefined>
  run: Run
  now: () => number
  /** Recorder seams for tests: how to spawn, probe and stop it. */
  storeOptions?: Pick<ProofStoreOptions, 'spawnRecorder' | 'isAlive' | 'stopProcess'>
  /** Seams for the hidden `record` command's loop. */
  recordOptions?: Pick<RecordLoopOptions, 'sleep' | 'signal' | 'tick' | 'now'>
}

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `orca-gif-proof: record a GIF proof of your work, as captioned frames.

Usage:
  orca-gif-proof start   [--manual] [--interval <seconds>] [--source auto|browser|window]
                         [--max-frames <n>] [--max-seconds <n>] [--worktree <sel>] [--force] [--json]
  orca-gif-proof snap    [--label "<text>"] [--source auto|browser|window|file] [--file <image>]
                         [--no-caption] [--worktree <sel>] [--json]
  orca-gif-proof finish  [--fps <n>] [--out <name.gif>] [--keep-frames] [--worktree <sel>] [--json]
  orca-gif-proof status  [--json]      the recording session and its frames
  orca-gif-proof list    [--json]      finished proofs, newest first
  orca-gif-proof remove <id>
  orca-gif-proof cancel
  orca-gif-proof doctor  [--json]      check ffmpeg and Orca
  orca-gif-proof install-skill [--scope worktree|user] [--worktree <sel>] [--json]
  orca-gif-proof --help | --version

Typical run: start, do your work, finish, and paste the Markdown line finish prints into
your summary. start launches a background recorder that captures the Orca browser tab (or
the Orca window) every second and keeps a frame only when the picture visibly changed.
snap --label "<text>" adds a labelled frame at a moment that matters. start --manual records
frames only on snap. The recorder stops by itself after --max-frames (120) or --max-seconds
(600), and when the session is finished or cancelled.

--worktree takes an Orca selector (active, current, path:<dir>, branch:<name>); without it the
proof goes to the git worktree of the current directory. Proofs live in .orca/gif-proofs/.
Exit codes: 0 ok, 1 failure, 2 bad usage, 3 ffmpeg missing.`

type Spec = { flags: string[]; values: string[]; positional: number }
const COMMON = { flags: ['json'], values: ['worktree'] }
const SPECS: Record<string, Spec> = {
  start: { flags: ['force', 'manual'], values: ['interval', 'source', 'max-frames', 'max-seconds'], positional: 0 },
  record: { flags: [], values: ['session', 'root'], positional: 0 },
  snap: { flags: ['no-caption'], values: ['label', 'source', 'file'], positional: 0 },
  finish: { flags: ['keep-frames'], values: ['fps', 'out'], positional: 0 },
  status: { flags: [], values: [], positional: 0 },
  list: { flags: [], values: [], positional: 0 },
  remove: { flags: [], values: [], positional: 1 },
  cancel: { flags: [], values: [], positional: 0 },
  doctor: { flags: [], values: [], positional: 0 },
  'install-skill': { flags: [], values: ['scope'], positional: 0 },
}

class UsageError extends Error {}

type Parsed = { flags: Set<string>; values: Map<string, string>; positional: string[] }

function parse(cmd: string, args: string[]): Parsed {
  const spec = SPECS[cmd]
  const flags = new Set<string>()
  const values = new Map<string, string>()
  const positional: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = a.slice(2, eq === -1 ? undefined : eq)
      if ([...spec.flags, ...COMMON.flags].includes(name)) {
        if (eq !== -1) throw new UsageError(`--${name} takes no value`)
        flags.add(name)
      } else if ([...spec.values, ...COMMON.values].includes(name)) {
        const v = eq !== -1 ? a.slice(eq + 1) : args[++i]
        if (v === undefined || (eq === -1 && v.startsWith('--'))) throw new UsageError(`--${name} needs a value`)
        values.set(name, v)
      } else {
        throw new UsageError(`Unknown option for ${cmd}: ${a}`)
      }
    } else {
      positional.push(a)
    }
  }
  if (positional.length > spec.positional) throw new UsageError(`Unexpected argument for ${cmd}: ${positional[spec.positional]}`)
  if (positional.length < spec.positional) throw new UsageError(`${cmd} needs an id`)
  return { flags, values, positional }
}

function version(): string {
  try {
    return JSON.parse(readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function defaultIo(): CliIo {
  return {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    cwd: process.cwd(),
    env: process.env,
    run: realRun,
    now: Date.now,
  }
}

function frameLine(f: Session['frames'][number], i: number): string {
  const n = String(i + 1).padStart(2, '0')
  return `  ${n}  ${f.label ?? '(no label)'}  [${f.auto ? 'auto, ' : ''}${f.source}${f.captioned ? '' : ', no caption'}]`
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function proofLine(p: Proof): string {
  const when = new Date(p.createdAt).toLocaleString()
  return `${p.id}  ${p.frameCount} frames  ${p.width}x${p.height}  ${kb(p.bytes)}  ${when}\n  ${p.embedPath}`
}

export async function main(argv: string[], ioIn?: Partial<CliIo>): Promise<number> {
  const io: CliIo = { ...defaultIo(), ...ioIn }
  const out = (t: string) => io.stdout(t.endsWith('\n') ? t : t + '\n')
  const err = (t: string) => io.stderr(t.endsWith('\n') ? t : t + '\n')
  const json = argv.includes('--json')

  const fail = (code: string, message: string, hint: string | undefined, exit: number): number => {
    if (json) out(JSON.stringify({ ok: false, error: hint ? { code, message, hint } : { code, message } }))
    else err(`orca-gif-proof: ${message}${hint ? `\n${hint}` : ''}`)
    return exit
  }

  const [cmd, ...rest] = argv
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    if (!cmd) {
      err(USAGE)
      return 2
    }
    out(USAGE)
    return 0
  }
  if (cmd === '--version' || cmd === '-v') {
    out(version())
    return 0
  }
  if (!SPECS[cmd]) return fail('usage', `Unknown command: ${cmd}`, 'Run `orca-gif-proof --help`.', 2)
  if (rest.includes('--help') || rest.includes('-h')) {
    out(USAGE)
    return 0
  }

  try {
    const a = parse(cmd, rest)
    const orcaBin = io.env.ORCA_CLI_COMMAND || 'orca'
    const rootFlag = a.values.get('root')
    const root = rootFlag ? path.resolve(rootFlag) : await resolveRoot({ cwd: io.cwd, worktree: a.values.get('worktree'), run: io.run, orcaBin })
    const store = createProofStore({
      root,
      run: io.run,
      now: io.now,
      orcaBin,
      ffmpegBin: io.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg',
      ...io.storeOptions,
    })
    const num = (name: string, min: number, integer = false): number | undefined => {
      const text = a.values.get(name)
      if (text === undefined) return undefined
      const v = Number(text)
      if (text.trim() === '' || !Number.isFinite(v) || v < min || (integer && !Number.isInteger(v))) {
        throw new UsageError(`--${name} must be ${integer ? 'a whole number' : 'a number'} of at least ${min}, got ${text}`)
      }
      return v
    }
    const ok = (result: unknown, human: string): number => {
      if (json) out(JSON.stringify({ ok: true, result }))
      else out(human)
      return 0
    }

    switch (cmd) {
      case 'start': {
        const manual = a.flags.has('manual')
        const source = a.values.get('source')
        if (source && !['auto', 'browser', 'window'].includes(source)) throw new UsageError(`--source must be auto, browser or window, got ${source}`)
        const interval = num('interval', 0.25)
        const maxFrames = num('max-frames', 1, true)
        const maxSeconds = num('max-seconds', 1)
        if (manual && (source || interval !== undefined || maxFrames !== undefined || maxSeconds !== undefined)) {
          throw new UsageError('--manual takes no recorder options (--interval, --source, --max-frames, --max-seconds)')
        }
        const s = await store.start({
          force: a.flags.has('force'),
          auto: !manual,
          intervalMs: interval === undefined ? undefined : Math.round(interval * 1000),
          source: source as CaptureSource | undefined,
          maxFrames,
          maxSeconds,
        })
        if (manual) {
          return ok(s, `Recording ${s.id} in ${root}, manual: frames only on snap.\nNext: orca-gif-proof snap --label "<what this step shows>" once per step, then orca-gif-proof finish`)
        }
        const r = s.recorder
        if (!r) {
          return ok(s, `Recording ${s.id} in ${root}, but the recorder process is not running, so frames come only from snap.\nNext: orca-gif-proof snap --label "<what this step shows>", then orca-gif-proof finish`)
        }
        const every = `every ${r.intervalMs / 1000} s from ${r.source === 'auto' ? 'the Orca browser tab, else the Orca window' : `the ${r.source}`}`
        return ok(
          s,
          `Recording ${s.id} in ${root}: capturing ${every}, keeping a frame whenever the picture changes.\n` +
            `Just do your work. At a key moment, orca-gif-proof snap --label "<what it shows>" adds a labelled frame.\n` +
            `When done: orca-gif-proof finish (stops the recorder and builds the GIF).`
        )
      }
      case 'snap': {
        const source = a.values.get('source')
        if (source && !['auto', 'browser', 'window', 'file'].includes(source)) {
          throw new UsageError(`--source must be auto, browser, window or file, got ${source}`)
        }
        const file = a.values.get('file')
        const r = await store.snap({
          label: a.values.get('label'),
          source: source as CaptureSource | undefined,
          file: file ? path.resolve(io.cwd, file) : undefined,
          caption: !a.flags.has('no-caption'),
        })
        const n = r.session.frames.length
        if (!json) for (const w of r.warnings) err(`warning: ${w}`)
        return ok(
          r,
          `Frame ${r.frame.file.replace(/\D/g, '').replace(/^0+(?=\d)/, '')} captured from ${r.frame.source}${r.frame.label ? `: ${r.frame.label}` : ''} (${n} in session).\nNext: snap the next step, or orca-gif-proof finish`
        )
      }
      case 'finish': {
        const fpsText = a.values.get('fps')
        const fps = fpsText === undefined ? undefined : Number(fpsText)
        if (fpsText !== undefined && (!Number.isFinite(fps) || fpsText.trim() === '')) throw new UsageError(`--fps must be a number, got ${fpsText}`)
        let outName = a.values.get('out')
        // A folder part is read from the current directory, as a shell user expects.
        if (outName && /[\\/]/.test(outName)) outName = path.resolve(io.cwd, outName)
        const p = await store.finish({ fps, out: outName, keepFrames: a.flags.has('keep-frames') })
        const md = proofMarkdown(p)
        if (json) return ok({ ...p, markdown: md }, '')
        return ok(p, `GIF proof: ${p.path}\n${p.frameCount} frames, ${p.width}x${p.height}, ${kb(p.bytes)}.\nPaste into your summary:\n\n${md}`)
      }
      case 'status': {
        const s = await store.active()
        if (!s) return ok(null, 'No session is recording.\nStart one: orca-gif-proof start')
        const lines = s.frames.map(frameLine)
        const rec = s.recorder
          ? `Recorder running (pid ${s.recorder.pid}, every ${s.recorder.intervalMs / 1000} s, ${s.recorder.source}).`
          : s.recorderStopped
            ? `Recorder stopped: ${s.recorderStopped.reason}.`
            : 'No recorder: frames only on snap.'
        return ok(
          s,
          `Recording ${s.id}${s.branch ? ` on ${s.branch}` : ''}, ${s.frames.length} frame${s.frames.length === 1 ? '' : 's'}. ${rec}\n${lines.join('\n')}${lines.length ? '\n' : ''}Next: orca-gif-proof snap --label "..." or orca-gif-proof finish`
        )
      }
      case 'record': {
        const sessionId = a.values.get('session')
        if (!sessionId) throw new UsageError('record needs --session <id>')
        const stored = JSON.parse(await readFile(path.join(store.dir, sessionId, 'session.json'), 'utf8').catch(() => 'null')) as Session | null
        if (!stored) return fail('no_session', `No session ${sessionId}`, undefined, 1)
        const r = stored.recorder
        const settings = { intervalMs: r?.intervalMs ?? 1000, source: r?.source ?? 'auto', maxFrames: r?.maxFrames ?? 120, maxSeconds: r?.maxSeconds ?? 600 }
        const ctrl = new AbortController()
        const stop = () => ctrl.abort()
        const own = !io.recordOptions?.signal
        if (own) {
          process.on('SIGTERM', stop)
          process.on('SIGINT', stop)
        }
        let exit: RecordExit
        try {
          exit = await recordLoop({ store, sessionId, settings, signal: ctrl.signal, ...io.recordOptions })
        } finally {
          if (own) {
            process.off('SIGTERM', stop)
            process.off('SIGINT', stop)
          }
        }
        return ok(exit, `Recorder stopped (${exit.reason}${exit.detail ? `: ${exit.detail}` : ''}) after ${exit.ticks} ticks, ${exit.kept} frames kept.`)
      }
      case 'list': {
        const proofs = await store.list()
        return ok(proofs, proofs.length ? proofs.map(proofLine).join('\n') : 'No proofs yet in this worktree.')
      }
      case 'remove': {
        const id = a.positional[0]
        await store.remove(id)
        return ok({ removed: id }, `Removed ${id}.`)
      }
      case 'cancel': {
        const s = await store.active()
        await store.cancel()
        return ok({ cancelled: s?.id ?? null }, s ? `Cancelled ${s.id}; its frames are deleted.` : 'No session was recording.')
      }
      case 'doctor': {
        const pf = await store.preflight()
        if (!pf.ffmpeg.ok) {
          if (!json) out(`ffmpeg: missing\norca: ${pf.orca.ok ? 'ok' : 'not answering'}`)
          return fail('ffmpeg_missing', 'ffmpeg was not found', pf.ffmpeg.hint ?? undefined, 3)
        }
        const lines = [
          `ffmpeg: ${pf.ffmpeg.version ?? 'ok'}`,
          `captions (drawtext): ${pf.ffmpeg.drawtext ? 'yes' : 'no, frames will have no caption bar'}`,
          `orca: ${pf.orca.ok ? 'ok' : 'not answering; use snap --file <image>'}`,
        ]
        return ok(pf, lines.join('\n'))
      }
      case 'install-skill': {
        const scope = a.values.get('scope') ?? 'worktree'
        if (scope !== 'worktree' && scope !== 'user') throw new UsageError(`--scope must be worktree or user, got ${scope}`)
        const mod = (await import('./core/skill-install.ts')) as {
          installSkill: (o: { scope: 'worktree' | 'user'; root: string; pluginDir: string; home?: string }) => Promise<{ written: string[] }>
        }
        const r = await mod.installSkill({ scope, root, pluginDir: PLUGIN_DIR, home: io.env.HOME || io.env.USERPROFILE || undefined })
        return ok(r, `Installed the gif-proof skill:\n${r.written.map((w) => `  ${w}`).join('\n')}`)
      }
    }
    return fail('usage', `Unknown command: ${cmd}`, undefined, 2)
  } catch (e) {
    if (e instanceof UsageError) return fail('usage', e.message, 'Run `orca-gif-proof --help`.', 2)
    if (e instanceof ProofError) return fail(e.code, e.message, e.hint, e.code === 'ffmpeg_missing' ? 3 : e.code === 'invalid' ? 2 : 1)
    return fail('error', (e as Error)?.message ?? String(e), undefined, 1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
