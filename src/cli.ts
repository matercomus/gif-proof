// orca-gif-proof: record GIF proofs from an agent's terminal. Argument parsing and output only;
// the work happens in the proof store.

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CaptureSource, Proof, ProofStoreOptions, Run, Session } from './core/types.ts'
import {
  createProofStore,
  DEFAULT_INTERVAL_MS,
  DEFAULT_MAX_FRAMES,
  DEFAULT_MAX_SECONDS,
  ProofError,
  proofMarkdown,
  realRun,
  resolveRoot,
} from './core/proof-store.ts'
import { parseAnnotations } from './core/annotations.ts'
import { clockText } from './core/ffmpeg.ts'
import { recordLoop, type RecordExit, type RecordLoopOptions } from './core/recorder.ts'
import { findChrome } from './core/cdp.ts'
import { ACT_VERBS, type ActVerb, smoothRecord } from './core/smooth.ts'
import { markRecorderStopped } from './core/proof-store.ts'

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
  recordOptions?: Pick<RecordLoopOptions, 'sleep' | 'signal' | 'tick' | 'now' | 'pointer' | 'overlap'>
}

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const USAGE = `orca-gif-proof: record a GIF proof of your work, a short captioned clip.

Usage:
  orca-gif-proof start   [--url <page>] [--annotations <json>] [--max-seconds <n>] [--worktree <sel>] [--force] [--json]
  orca-gif-proof act     goto <url> | click <selector> | fill <selector> <text> | type <text> | press <key>
                         | hover <selector> | scroll <pixels|top|bottom|selector> | wait <ms>   [--json]
  orca-gif-proof start --steps [--manual] [--video] [--interval <seconds>] [--source auto|browser|window]
                         [--annotations <json>] [--max-frames <n>] [--max-seconds <n>] [--worktree <sel>] [--force] [--json]
  orca-gif-proof snap    [--label "<text>"] [--source auto|browser|window|file] [--file <image>]
                         [--annotations <json>] [--worktree <sel>] [--json]
  orca-gif-proof finish  [--max-hold <seconds>] [--no-cursor] [--max-width <px>] [--fps <n>]
                         [--out <name.gif>] [--keep-frames] [--worktree <sel>] [--json]
  orca-gif-proof status  [--json]      the recording session and its frames
  orca-gif-proof list    [--json]      finished proofs, newest first
  orca-gif-proof remove <id>           delete a proof, and the copy --out made
  orca-gif-proof cancel
  orca-gif-proof doctor  [--json]      check ffmpeg, Orca and video recording
  orca-gif-proof install-skill [--scope worktree|user] [--worktree <sel>] [--json]
  orca-gif-proof --help | --version

Typical run (smooth, the default): start --url <page>, drive the page with act, snap at key
moments, finish, and paste the Markdown line finish prints into your summary. start opens the
page in a headless Chrome and streams it at up to 30 frames a second; each act glides a drawn
cursor to its target, ripples on clicks, types visibly and scrolls smoothly. finish keeps the
motion around each action in real time, cuts the waits between them, holds each snap (1.6 s)
so its label can be read, and plays at a steady 20 fps. It needs Chrome or Chromium
(ORCA_GIF_PROOF_CHROME names one elsewhere). Snap annotations mark that held still; start
annotations follow their elements on every frame, and a start redaction hides its element in
the page itself, so no frame ever holds it.

start --steps records the Orca browser tab in stills instead, the old mode: drive it with orca
goto / click / fill. It launches a background recorder that captures the Orca browser tab (or
the Orca window) every --interval (0.25 s) and keeps a frame only when the picture visibly
changed; in the browser it also follows the pointer. snap --label "<text>" adds a labelled
frame at a moment that matters. start --manual records frames only on snap. The recorder
stops by itself after --max-frames (600) or --max-seconds (600), and when the session is
finished or cancelled.

--annotations accepts one JSON object or an array. On start it covers every capture. On
snap it covers that step. Example: --annotations '{"kind":"outline","selector":"#save"}'.
Put redactions on start for automatic sessions. Annotations require still-frame capture.

start --video also records the Orca window at 30 frames a second, for animations stills
cannot show; the tab must stay visible on screen, it works on GNOME only today, and it falls
back to stills (saying why) when it cannot record. finish then writes <name>.mp4 beside the
GIF and cuts the GIF from the video; --fps does not apply to a video session.

finish plays frames in real time: each shows as long as it was on screen, at most
--max-hold (1.5 s) so waiting is cut; a label stays up until the next one; a cursor glides
to each click and field, with a ring on clicks (--no-cursor leaves it out). The GIF is at
most --max-width (960) px wide. --fps <n> instead shows every frame equally long, no cursor.

--worktree takes an Orca selector (active, current, path:<dir>, branch:<name>); without it the
proof goes to the git worktree of the current directory. Proofs live in .orca/gif-proofs/.
Exit codes: 0 ok, 1 failure, 2 bad usage, 3 ffmpeg missing.`

type Spec = { flags: string[]; values: string[]; positional: number }
const COMMON = { flags: ['json'], values: ['worktree'] }
const SPECS: Record<string, Spec> = {
  start: { flags: ['force', 'manual', 'video', 'steps'], values: ['annotations', 'interval', 'source', 'max-frames', 'max-seconds', 'url'], positional: 0 },
  act: { flags: [], values: [], positional: -1 },
  record: { flags: [], values: ['session', 'root'], positional: 0 },
  snap: { flags: [], values: ['annotations', 'label', 'source', 'file'], positional: 0 },
  finish: { flags: ['keep-frames', 'no-cursor'], values: ['fps', 'out', 'max-hold', 'max-width'], positional: 0 },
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
        if (name === 'annotations' && values.has(name)) throw new UsageError('Use one --annotations array for multiple overlays')
        values.set(name, v)
      } else {
        throw new UsageError(`Unknown option for ${cmd}: ${a}`)
      }
    } else {
      positional.push(a)
    }
  }
  if (spec.positional < 0) return { flags, values, positional }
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
  return `  ${n}  ${clockText(f.at)}  ${f.label ?? '(no label)'}  [${f.auto ? 'auto, ' : 'snap, '}${f.source}]`
}

function secs(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

function kb(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** What start says about video: recording, or why not. Empty when video was not asked for. */
function videoLine(s: Session): string {
  if (s.video) return `Video: recording the screen at 30 frames a second (${s.video.backend}); keep the tab visible until finish.\n`
  if (s.videoUnavailable) return `Video: not recording, stills only. ${s.videoUnavailable}\n`
  return ''
}

function proofLine(p: Proof): string {
  const when = new Date(p.createdAt).toLocaleString()
  return `${p.id}  ${p.frameCount} frame${p.frameCount === 1 ? '' : 's'}  ${secs(p.durationMs)}  ${p.width}x${p.height}  ${kb(p.bytes)}${p.video ? `  + video ${kb(p.video.bytes)}` : ''}  ${when}\n  ${p.embedPath}`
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

    const annotationJson = a.values.get('annotations')
    let annotations
    if (annotationJson !== undefined) {
      try {
        annotations = parseAnnotations(JSON.parse(annotationJson))
      } catch (error) {
        throw new UsageError(error instanceof SyntaxError ? '--annotations needs valid JSON' : (error as Error).message)
      }
    }
    switch (cmd) {
      case 'start': {
        const manual = a.flags.has('manual')
        const source = a.values.get('source')
        if (source && !['auto', 'browser', 'window'].includes(source)) throw new UsageError(`--source must be auto, browser or window, got ${source}`)
        const interval = num('interval', 0.1)
        const maxFrames = num('max-frames', 1, true)
        const maxSeconds = num('max-seconds', 1)
        const video = a.flags.has('video')
        const url = a.values.get('url')
        // Smooth is the default; any stills option, or --steps, picks the old mode.
        const steps = a.flags.has('steps') || manual || video || source !== undefined || interval !== undefined || maxFrames !== undefined
        if (steps && url !== undefined) throw new UsageError('--url opens the smooth recording browser; --steps, --manual, --video, --source, --interval and --max-frames record the Orca tab')
        if (!steps) {
          const s = await store.start({ annotations, force: a.flags.has('force'), auto: true, maxSeconds, smooth: { url: url ?? null } })
          return ok(
            s,
            `Recording ${s.id} in ${root}: smooth video of ${url ?? 'a blank page'} in a headless Chrome, up to 30 frames a second.\n` +
              `Drive it with orca-gif-proof act (goto, click, fill, type, press, hover, scroll, wait); each action shows a gliding cursor.\n` +
              `At a key moment, orca-gif-proof snap --label "<what it shows>" holds that picture with its caption.\n` +
              `When done: orca-gif-proof finish (stops the recorder and builds the GIF).`
          )
        }
        if (manual && (video || source || interval !== undefined || maxFrames !== undefined || maxSeconds !== undefined)) {
          throw new UsageError('--manual takes no recorder options (--video, --interval, --source, --max-frames, --max-seconds)')
        }
        const s = await store.start({
          annotations,
          force: a.flags.has('force'),
          auto: !manual,
          intervalMs: interval === undefined ? undefined : Math.round(interval * 1000),
          source: source as CaptureSource | undefined,
          maxFrames,
          maxSeconds,
          video: video || undefined,
        })
        if (manual) {
          return ok(s, `Recording ${s.id} in ${root}, manual: frames only on snap.\nNext: orca-gif-proof snap --label "<what this step shows>" once per step, then orca-gif-proof finish`)
        }
        const r = s.recorder
        if (!r) {
          return ok(s, `Recording ${s.id} in ${root}, but the recorder process is not running, so frames come only from snap.\n${videoLine(s)}Next: orca-gif-proof snap --label "<what this step shows>", then orca-gif-proof finish`)
        }
        const every = `every ${r.intervalMs / 1000} s from ${r.source === 'auto' ? 'the Orca browser tab, else the Orca window' : `the ${r.source}`}`
        return ok(
          s,
          `Recording ${s.id} in ${root}: capturing ${every}, keeping a frame whenever the picture changes${r.source === 'window' ? '' : ' and following the pointer in the browser'}.\n` +
            videoLine(s) +
            `Just do your work. At a key moment, orca-gif-proof snap --label "<what it shows>" adds a labelled frame.\n` +
            `When done: orca-gif-proof finish (stops the recorder and builds the GIF).`
        )
      }
      case 'act': {
        const [verb, ...args] = a.positional
        if (!verb || !ACT_VERBS.includes(verb as ActVerb)) throw new UsageError(`act needs one of: ${ACT_VERBS.join(', ')}`)
        const r = await store.act(verb as ActVerb, args)
        return ok(r, `${verb} done in ${(r.ms / 1000).toFixed(1)} s${r.url ? ` (${r.url})` : ''}.`)
      }
      case 'snap': {
        const source = a.values.get('source')
        if (source && !['auto', 'browser', 'window', 'file'].includes(source)) {
          throw new UsageError(`--source must be auto, browser, window or file, got ${source}`)
        }
        const file = a.values.get('file')
        const r = await store.snap({
          annotations,
          label: a.values.get('label'),
          source: source as CaptureSource | undefined,
          file: file ? path.resolve(io.cwd, file) : undefined,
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
        const maxHold = num('max-hold', 0.1)
        const maxWidth = num('max-width', 64, true)
        const cursor = !a.flags.has('no-cursor')
        if (fps !== undefined && (maxHold !== undefined || !cursor)) throw new UsageError('--fps shows every frame equally long: --max-hold and --no-cursor do not apply')
        let outName = a.values.get('out')
        // A folder part is read from the current directory, as a shell user expects.
        if (outName && /[\\/]/.test(outName)) outName = path.resolve(io.cwd, outName)
        const p = await store.finish({
          fps,
          maxHoldMs: maxHold === undefined ? undefined : Math.round(maxHold * 1000),
          cursor,
          maxWidth,
          out: outName,
          keepFrames: a.flags.has('keep-frames'),
        })
        const md = proofMarkdown(p)
        if (!json) for (const w of p.warnings ?? []) err(`warning: ${w}`)
        if (json) return ok({ ...p, markdown: md }, '')
        const timing = p.video ? `${p.fps} fps, cut from the video` : p.fps ? `${p.fps} fps` : 'real timing'
        const vid = p.video ? `\nVideo: ${p.video.path}, ${secs(p.video.durationMs)} at ${p.video.fps} fps, ${p.video.width}x${p.video.height}, ${kb(p.video.bytes)}.` : ''
        return ok(p, `GIF proof: ${p.path}\n${p.frameCount} frame${p.frameCount === 1 ? '' : 's'}, ${secs(p.durationMs)} (${timing}), ${p.width}x${p.height}, ${kb(p.bytes)}.${vid}\nPaste into your summary:\n\n${md}`)
      }
      case 'status': {
        const s = await store.active()
        if (!s) return ok(null, 'No session is recording.\nStart one: orca-gif-proof start')
        const lines = s.frames.map(frameLine)
        const rec = s.recorder && s.captureMode === 'smooth'
          ? `Smooth recorder running (pid ${s.recorder.pid}, browser ${s.smooth?.port ? `on port ${s.smooth.port}` : 'starting'}); drive it with orca-gif-proof act.`
          : s.recorder
          ? `Recorder running (pid ${s.recorder.pid}, every ${s.recorder.intervalMs / 1000} s, ${s.recorder.source}).`
          : s.recorderStopped
            ? `Recorder stopped: ${s.recorderStopped.reason}`
            : 'No recorder: frames only on snap.'
        const clicks = s.pointer.filter((e) => e.kind === 'click' || e.kind === 'input').length
        const ptr = s.pointer.length ? ` Pointer: ${clicks} click${clicks === 1 ? '' : 's'} or field${clicks === 1 ? '' : 's'} seen.` : ''
        const vid = s.video ? ` Video recording (${s.video.backend}, pid ${s.video.pid}).` : s.videoUnavailable ? ` No video: ${s.videoUnavailable}` : ''
        return ok(
          s,
          `Recording ${s.id}${s.branch ? ` on ${s.branch}` : ''}, ${s.frames.length} frame${s.frames.length === 1 ? '' : 's'}. ${rec}${vid}${ptr}\n${lines.join('\n')}${lines.length ? '\n' : ''}Next: orca-gif-proof snap --label "..." or orca-gif-proof finish`
        )
      }
      case 'record': {
        const sessionId = a.values.get('session')
        if (!sessionId) throw new UsageError('record needs --session <id>')
        const stored = JSON.parse(await readFile(path.join(store.dir, sessionId, 'session.json'), 'utf8').catch(() => 'null')) as Session | null
        if (!stored) return fail('no_session', `No session ${sessionId}`, undefined, 1)
        const r = stored.recorder
        const settings = {
          intervalMs: r?.intervalMs ?? DEFAULT_INTERVAL_MS,
          source: r?.source ?? 'auto',
          maxFrames: r?.maxFrames ?? DEFAULT_MAX_FRAMES,
          maxSeconds: r?.maxSeconds ?? DEFAULT_MAX_SECONDS,
        }
        const ctrl = new AbortController()
        const stop = () => ctrl.abort()
        const own = !io.recordOptions?.signal
        if (own) {
          process.on('SIGTERM', stop)
          process.on('SIGINT', stop)
        }
        if (stored.captureMode === 'smooth') {
          try {
            const chrome = findChrome(io.env)
            if (!chrome) throw new Error('No Chrome or Chromium was found')
            const exit = await smoothRecord({
              sdir: path.join(store.dir, sessionId),
              chrome,
              url: stored.smooth?.url ?? null,
              annotations: stored.annotations ?? [],
              viewport: stored.smooth?.viewport,
              maxSeconds: settings.maxSeconds,
              signal: ctrl.signal,
              ready: (info) => store.smoothReady(sessionId, info),
              stillActive: async () => JSON.parse(await readFile(path.join(store.dir, 'active.json'), 'utf8').catch(() => '{}')).sessionId === sessionId,
            })
            if (exit.reason === 'max_seconds' || exit.reason === 'browser_closed') {
              await markRecorderStopped(store.dir, sessionId, exit.reason === 'max_seconds' ? 'max_seconds' : 'capture_failed', exit.reason === 'max_seconds' ? `It reached its time limit of ${settings.maxSeconds} seconds.` : 'The recording browser closed.', io.now())
            }
            return ok(exit, `Recorder stopped (${exit.reason}) after ${exit.frames} frames.`)
          } catch (e) {
            await markRecorderStopped(store.dir, sessionId, 'capture_failed', `The recording browser failed: ${(e as Error).message}`, io.now()).catch(() => {})
            throw e
          } finally {
            if (own) {
              process.off('SIGTERM', stop)
              process.off('SIGINT', stop)
            }
          }
        }
        let exit: RecordExit
        try {
          const overlap = stored.annotations?.some(a => a.selector) ? 1 : undefined
          exit = await recordLoop({ store, sessionId, settings, signal: ctrl.signal, overlap, ...io.recordOptions })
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
          `smooth (default): ${findChrome(io.env) ? `yes, ${findChrome(io.env)}` : 'no Chrome or Chromium found; set ORCA_GIF_PROOF_CHROME or use start --steps'}`,
          `video (start --steps --video): ${pf.screencast.ok ? `yes, ${pf.screencast.backend}. ${pf.screencast.reason}` : `no, stills only. ${pf.screencast.reason}`}`,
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
