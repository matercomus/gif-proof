// gif-proof: record GIF proofs from an agent's terminal. Argument parsing and output only;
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
import { defaultOrcaBin } from './core/runtime.ts'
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

const USAGE = `Record a browser walkthrough as a captioned GIF.

  gif-proof start --url <page>
  gif-proof act click "<CSS selector>"
  gif-proof snap --label "Opened the details"
  gif-proof finish --out ./walkthrough.gif

Record
  start [--url <page>] [--profile <name>] [--annotations <json>] [--max-seconds <n>] [--force]
      Open headless Chrome or Chromium with a fresh temporary profile, deleted when the
      recording ends. With no URL, start on a blank page. --profile <name> keeps a named
      profile in gif-proof's state folder instead, for sign-ins that must survive.
      --force discards the current recording and its frames.
  act goto <url> | click <selector> | hover <selector> | fill <selector> <text>
  act type <text> | press <key> | scroll <pixels|top|bottom|selector> | wait <ms>
      Drive the recording browser. Idle gaps between actions are trimmed at export.
  snap [--label <text>] [--annotations <json>] [--source auto|browser|window|file] [--file <image>]
      Hold a state with an optional caption. In stills mode, choose a source or supply a file.
  finish [--out <name.gif>] [--max-width <px>] [--keep-frames]
      Give --out a path such as ./demo.gif to copy the GIF. A bare name only names the stored proof. Smooth exports default to 960 px at 20 fps.
  status | list                 Show the active session or browse finished proofs.
  cancel | remove <id>          Discard a session or delete a proof and its exported copy.

Optional Orca stills and video
  start --steps [--source auto|browser|window] [--interval <seconds>] [--max-frames <n>]
                [--max-seconds <n>] [--annotations <json>] [--video] [--force]
  start --steps --manual        Capture only when you call snap.
      Drive the Orca tab or window while the recorder keeps changed frames.
  start --steps --orca-profile new|<id> [--url <page>]
      Open the recording's own Orca tab in a fresh isolated profile (new, deleted at the end)
      or an isolated profile you made; every capture targets that tab.

Browser profiles
  A recording never uses your own browser profile, where a test sign-in would sign you out.
  Orca stills refuse a tab in Orca's Default or an imported profile, and --profile refuses a
  folder inside your browser's own profiles. --allow-default-profile on start overrides both.
      --video enables desktop video on GNOME Wayland and falls back to stills if unavailable.
  finish [--max-hold <seconds>] [--no-cursor] | finish --fps <n>
      Adjust still-frame timing and cursor rendering, or export at a fixed frame rate.

Annotations
  Pass one JSON object or an array to --annotations on start (whole session) or snap (one step).
  Example: --annotations '{"kind":"outline","selector":"#save"}'
  Kinds: highlight, outline, badge, text, redact. Set redactions at start. Video excludes annotations.

Setup
  doctor                        Check FFmpeg (7.0+) and Chrome; include available Orca features.
  install-skill [--scope worktree|user]
                                Install recording instructions for your coding agent.
  --help | --version

Commands accept --json for structured output and --worktree <selector> to select an Orca
worktree. By default, proofs live in .gif-proofs/ under the current project.
orca-gif-proof remains available as a compatibility alias.
Exit codes: 0 success, 1 recording or export failure, 2 invalid input, 3 FFmpeg unavailable or too old.`

type Spec = { flags: string[]; values: string[]; positional: number }
const COMMON = { flags: ['json'], values: ['worktree'] }
const SPECS: Record<string, Spec> = {
  start: { flags: ['force', 'manual', 'video', 'steps', 'allow-default-profile'], values: ['annotations', 'interval', 'source', 'max-frames', 'max-seconds', 'url', 'profile', 'orca-profile'], positional: 0 },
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
    else err(`gif-proof: ${message}${hint ? `\n${hint}` : ''}`)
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
  if (!SPECS[cmd]) return fail('usage', `Unknown command: ${cmd}`, 'Run `gif-proof --help`.', 2)
  if (rest.includes('--help') || rest.includes('-h')) {
    out(USAGE)
    return 0
  }

  try {
    const a = parse(cmd, rest)
    const orcaBin = defaultOrcaBin(io.env)
    const rootFlag = a.values.get('root')
    const root = rootFlag ? path.resolve(rootFlag) : await resolveRoot({ cwd: io.cwd, worktree: a.values.get('worktree'), run: io.run, orcaBin })
    const store = createProofStore({
      root,
      ...(cmd === 'record' && { recorderSessionId: a.values.get('session') }),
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
        const profile = a.values.get('profile')
        const orcaProfile = a.values.get('orca-profile')
        const allowDefaultProfile = a.flags.has('allow-default-profile') || undefined
        // Smooth is the default; any stills option, or --steps, picks the old mode.
        const steps = a.flags.has('steps') || manual || video || source !== undefined || interval !== undefined || maxFrames !== undefined || orcaProfile !== undefined
        if (steps && url !== undefined && orcaProfile === undefined) throw new UsageError('--url opens the smooth recording browser, or with --orca-profile the Orca tab; --steps, --manual, --video, --source, --interval and --max-frames record the worktree\'s Orca tab')
        if (steps && profile !== undefined) throw new UsageError('--profile names the smooth recording browser\'s profile; for Orca stills use --orca-profile')
        if (orcaProfile !== undefined && !orcaProfile.trim()) throw new UsageError('--orca-profile needs new or a profile id')
        if (!steps) {
          const s = await store.start({ annotations, force: a.flags.has('force'), auto: true, maxSeconds, smooth: { url: url ?? null, profile: profile ?? null }, allowDefaultProfile })
          return ok(
            s,
            `Recording ${s.id} in ${root}: smooth video of ${url ?? 'a blank page'} in a headless Chrome (${s.smooth?.profile ? `profile "${s.smooth.profile}", kept` : 'temporary profile, deleted at the end'}), up to 30 frames a second.\n` +
              `Drive it with gif-proof act (goto, click, fill, type, press, hover, scroll, wait); each action shows a gliding cursor.\n` +
              `At a key moment, gif-proof snap --label "<what it shows>" holds that picture with its caption.\n` +
              `When done: gif-proof finish (stops the recorder and builds the GIF).`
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
          ...(orcaProfile !== undefined && { orcaProfile: { profile: orcaProfile.trim(), url: url ?? null } }),
          allowDefaultProfile,
        })
        if (manual) {
          return ok(s, `Recording ${s.id} in ${root}, manual: frames only on snap.\nNext: gif-proof snap --label "<what this step shows>" once per step, then gif-proof finish`)
        }
        const r = s.recorder
        if (!r) {
          return ok(s, `Recording ${s.id} in ${root}, but the recorder process is not running, so frames come only from snap.\n${videoLine(s)}Next: gif-proof snap --label "<what this step shows>", then gif-proof finish`)
        }
        const every = `every ${r.intervalMs / 1000} s from ${r.source === 'auto' ? 'the Orca browser tab, else the Orca window' : `the ${r.source}`}`
        return ok(
          s,
          `Recording ${s.id} in ${root}: capturing ${every}, keeping a frame whenever the picture changes${r.source === 'window' ? '' : ' and following the pointer in the browser'}.\n` +
            videoLine(s) +
            `Just do your work. At a key moment, gif-proof snap --label "<what it shows>" adds a labelled frame.\n` +
            `When done: gif-proof finish (stops the recorder and builds the GIF).`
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
          `Frame ${r.frame.file.replace(/\D/g, '').replace(/^0+(?=\d)/, '')} captured from ${r.frame.source}${r.frame.label ? `: ${r.frame.label}` : ''} (${n} in session).\nNext: snap the next step, or gif-proof finish`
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
        if (!s) return ok(null, 'No session is recording.\nStart one: gif-proof start')
        const lines = s.frames.map(frameLine)
        const rec = s.recorder && s.captureMode === 'smooth'
          ? `Smooth recorder running (pid ${s.recorder.pid}, browser ${s.smooth?.port ? `on port ${s.smooth.port}` : 'starting'}); drive it with gif-proof act.`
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
          `Recording ${s.id}${s.branch ? ` on ${s.branch}` : ''}, ${s.frames.length} frame${s.frames.length === 1 ? '' : 's'}. ${rec}${vid}${ptr}\n${lines.join('\n')}${lines.length ? '\n' : ''}Next: gif-proof snap --label "..." or gif-proof finish`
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
              profileDir: stored.smooth?.profile ? stored.smooth.profileDir : null,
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
          if (!json) out(`ffmpeg: ${pf.ffmpeg.version ?? 'unavailable'}`)
          return fail('ffmpeg_missing', 'A working FFmpeg 7.0 or newer is required', pf.ffmpeg.hint ?? undefined, 3)
        }
        const lines = [
          `ffmpeg: ${pf.ffmpeg.version ?? 'ok'} (requires 7.0 or newer)`,
          `captions (drawtext): ${pf.ffmpeg.drawtext ? 'yes' : 'no, frames will have no caption bar'}`,
          `smooth (default): ${findChrome(io.env) ? `yes, ${findChrome(io.env)}` : 'install Chrome or Chromium, or set ORCA_GIF_PROOF_CHROME to its executable'}`,
        ]
        if (pf.orca.ok) {
          lines.push('orca: ok')
          lines.push(`video (start --steps --video): ${pf.screencast.ok ? `yes, ${pf.screencast.backend}. ${pf.screencast.reason}` : `no, stills only. ${pf.screencast.reason}`}`)
        }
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
    if (e instanceof UsageError) return fail('usage', e.message, 'Run `gif-proof --help`.', 2)
    if (e instanceof ProofError) return fail(e.code, e.message, e.hint, e.code === 'ffmpeg_missing' ? 3 : e.code === 'invalid' ? 2 : 1)
    return fail('error', (e as Error)?.message ?? String(e), undefined, 1)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
