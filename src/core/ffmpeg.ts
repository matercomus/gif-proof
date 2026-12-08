// Internal to the proof store: pure builders for every ffmpeg call, so tests can assert the
// exact arguments. Every call runs with `cwd` set to the session folder and names its files
// relative to it, so no path is ever interpolated into a filter string.

/** Background of the caption bar and of the padding added when frame sizes differ. */
export const BAR_COLOR = '0x16181d'
export const TEXT_COLOR = '0xf2f4f8'
export const MUTED_COLOR = '0xa4abb8'

export function frameName(n: number): string {
  return `frame-${String(n).padStart(3, '0')}.png`
}

/** Width and height from a PNG's IHDR chunk, or null when `buf` is not a PNG. */
export function pngSize(buf: Uint8Array): { width: number; height: number } | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (buf.length < 24 || sig.some((b, i) => buf[i] !== b)) return null
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

/**
 * Caption geometry from the image width: one rule for 1x and 2x screenshots, so text keeps the
 * same share of the frame (about 27px on a 1280px frame, 54px on 2560px).
 */
export function captionLayout(width: number): { fontSize: number; bar: number; pad: number } {
  const fontSize = Math.max(12, Math.round(width / 48))
  return { fontSize, bar: Math.round(fontSize * 2), pad: Math.round(fontSize * 0.8) }
}

/**
 * `02 · Clicked login`, cut with an ellipsis so it never runs into the time on the right.
 * `step` null (real timing, where frames are not steps): the label alone, or nothing.
 */
export function captionLeftText(step: number | null, label: string | null, width: number): string {
  const num = step === null ? '' : String(step).padStart(2, '0')
  const clean = (label ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return num
  const { fontSize, pad } = captionLayout(width)
  // Room left of the time ("HH:MM:SS" is ~8 chars), at a conservative 0.6em per character.
  const timeWidth = 8 * fontSize * 0.6
  const maxChars = Math.max(4, Math.floor((width - 3 * pad - timeWidth) / (fontSize * 0.6)) - (num ? num.length + 3 : 0))
  const chars = Array.from(clean)
  const text = chars.length > maxChars ? chars.slice(0, maxChars - 1).join('').trimEnd() + '…' : clean
  return num ? `${num} · ${text}` : text
}

export function clockText(at: number): string {
  const d = new Date(at)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

/** Converts any image ffmpeg reads into a PNG. */
export function toPngArgs(input: string, output: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', '-update', '1', '-f', 'image2', '-c:v', 'png', output]
}

/**
 * Prepares one frame for the GIF: fits it into the output picture size (lanczos, centred on the
 * bar colour, so every frame has one size), then, with `caption`, pads the caption bar below
 * and draws the text from files. One bar height for the whole GIF: the picture never jumps.
 */
export function prepareArgs(o: {
  input: string
  output: string
  width: number
  height: number
  caption: { leftFile: string | null; rightFile: string; leftFontOption?: string } | null
}): string[] {
  const { width: w, height: h } = o
  const fit = `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BAR_COLOR},setsar=1`
  const parts = [fit]
  if (o.caption) {
    const { fontSize, bar, pad } = captionLayout(w)
    const y = `h-${bar}+(${bar}-lh)/2`
    const common = `fontsize=${fontSize}:expansion=none:y_align=font:y=${y}`
    parts.push(`pad=iw:ih+${bar}:0:0:color=${BAR_COLOR}`)
    if (o.caption.leftFile) parts.push(`drawtext=textfile=${o.caption.leftFile}:${common}${o.caption.leftFontOption ?? ''}:fontcolor=${TEXT_COLOR}:x=${pad}`)
    parts.push(`drawtext=textfile=${o.caption.rightFile}:${common}:fontcolor=${MUTED_COLOR}:x=w-tw-${pad}`)
  }
  // One pixel format for every frame: the concat demuxer fails on a mix (a grey PNG among RGB ones).
  parts.push('format=rgb24')
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', o.input, '-vf', parts.join(','), '-frames:v', '1', '-update', '1', o.output]
}

/** Picture size of the GIF: the first frame's, scaled down to `maxWidth` when wider. */
export function outputSize(first: { width: number; height: number }, maxWidth: number): { width: number; height: number } {
  if (first.width <= maxWidth) return first
  return { width: maxWidth, height: Math.max(1, Math.round((first.height * maxWidth) / first.width)) }
}

/** The prepared (captioned) frames, in GIF order: cap-001.png … */
export const PREPARED_PATTERN = 'cap-%03d.png'
export function preparedName(n: number): string {
  return `cap-${String(n).padStart(3, '0')}.png`
}

function inputArgs(fps: number): string[] {
  return ['-framerate', String(fps), '-start_number', '1', '-i', PREPARED_PATTERN]
}

/**
 * Fixed rate, pass 1: one palette for the whole GIF. `stats_mode=full` weighs every pixel of
 * every frame, which keeps the few colours UI text and borders use instead of spending the
 * palette on one frame's gradients.
 */
export function paletteArgs(o: { fps: number; palette: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs(o.fps),
    '-vf', 'palettegen=stats_mode=full:max_colors=256',
    '-frames:v', '1', '-update', '1', o.palette,
  ]
}

/** How long the last frame stays up before the GIF loops: one frame plus at least a second. */
export function finalDelayCs(fps: number): number {
  return Math.min(65535, Math.round(100 * (1 / fps + Math.max(1, 1 / fps))))
}

const PALETTEUSE = 'paletteuse=dither=sierra2_4a:diff_mode=rectangle'

/**
 * Fixed rate, pass 2: maps frames onto the palette. `sierra2_4a` error diffusion avoids banding
 * in gradients and photos while staying finer than bayer's cross-hatch on text;
 * `diff_mode=rectangle` re-dithers only the changed region, so static UI stays pixel-identical
 * between frames (no shimmer, smaller file).
 */
export function gifArgs(o: { fps: number; palette: string; output: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs(o.fps),
    '-i', o.palette,
    '-filter_complex', `[0:v][1:v]${PALETTEUSE}`,
    '-loop', '0', '-final_delay', String(finalDelayCs(o.fps)),
    '-f', 'gif', o.output,
  ]
}

/**
 * Real timing. Input 0 is the ffconcat list (`list`) that holds each picture's duration; with
 * a cursor, `overlays` names the extra sprite inputs and `script` the filter script file that
 * draws them and ends in `[v]` (ffmpeg reads it with `-/filter_complex`, so no expression is
 * ever on the command line).
 */
type RealInput = { list: string; overlays: string[]; script: string | null }

function realInputs(o: RealInput): string[] {
  return ['-f', 'concat', '-safe', '0', '-i', o.list, ...o.overlays.flatMap((f) => ['-i', f])]
}

/** The script for a pass: the overlay body plus this pass's tail. */
export function realScript(body: string | null, tail: 'palette' | 'gif', paletteInput: number): string {
  const head = body ?? '[0:v]null[v]'
  const end = tail === 'palette' ? '[v]palettegen=stats_mode=full:max_colors=256' : `[v][${paletteInput}:v]${PALETTEUSE}`
  return `${head.trimEnd().replace(/;?$/, ';')}\n${end}\n`
}

export function realPaletteArgs(o: RealInput & { palette: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...realInputs(o),
    ...(o.script ? ['-/filter_complex', o.script] : ['-vf', 'palettegen=stats_mode=full:max_colors=256']),
    '-frames:v', '1', '-update', '1', o.palette,
  ]
}

/** `-fps_mode vfr` keeps each picture's own duration; the last one's comes from `-final_delay`. */
export function realGifArgs(o: RealInput & { palette: string; output: string; finalDelayCs: number }): string[] {
  const p = 1 + o.overlays.length
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...realInputs(o),
    '-i', o.palette,
    ...(o.script ? ['-/filter_complex', o.script] : ['-filter_complex', `[0:v][${p}:v]${PALETTEUSE}`]),
    '-fps_mode', 'vfr', '-loop', '0', '-final_delay', String(Math.max(1, Math.min(65535, Math.round(o.finalDelayCs)))),
    '-f', 'gif', o.output,
  ]
}

/** Release floor for file-backed filter graph options used by every timed export. */
export function ffmpegProblem(code: number, output: string): string | null {
  if (code !== 0) return code === 127 ? 'ffmpeg was not found' : 'ffmpeg could not run'
  const major = /^ffmpeg version (?:n)?(\d+)\./m.exec(output)?.[1]
  // Development builds can have a git hash instead of a release number.
  if (major && Number(major) < 7) return `FFmpeg 7.0 or newer is required (found ${/^ffmpeg version (\S+)/m.exec(output)?.[1]})`
  return null
}

/** Install commands for this platform, one per line, ready to paste into a terminal. */
export function installHint(platform: string = process.platform): string {
  if (platform === 'darwin') return ['brew install ffmpeg-full', 'export PATH="$(brew --prefix ffmpeg-full)/bin:$PATH"'].join('\n')
  if (platform === 'win32') return ['winget install --id Gyan.FFmpeg --exact', '# PowerShell, only for a build outside PATH:', "$env:ORCA_GIF_PROOF_FFMPEG = 'C:\\path\\to\\ffmpeg.exe'"].join('\n')
  return [
    'sudo dnf install ffmpeg   # Fedora',
    'sudo apt install ffmpeg   # Debian 13 or another release with FFmpeg 7+',
    'export ORCA_GIF_PROOF_FFMPEG=/path/to/ffmpeg   # only for a build outside PATH',
  ].join('\n')
}

export function drawtextHint(platform: string = process.platform): string {
  return `This ffmpeg has no drawtext filter (built without libfreetype), so the GIF has no captions. Install a full build:\n${installHint(platform)}`
}

/** The last meaningful stderr lines, for error messages. */
export function stderrTail(stderr: string, lines = 3): string {
  return stderr.trim().split(/\r?\n/).filter(Boolean).slice(-lines).join(' | ')
}

// ------------------------------------------------------------- change detection

/** Size of the greyscale signature a capture is reduced to for change detection. */
export const SIG_WIDTH = 96
export const SIG_HEIGHT = 54

/** Reduces an image to SIG_WIDTH x SIG_HEIGHT 8-bit grey, area-averaged, as raw bytes. */
export function signatureArgs(input: string, output: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y', '-i', input,
    '-vf', `scale=${SIG_WIDTH}:${SIG_HEIGHT}:flags=area,format=gray`,
    '-frames:v', '1', '-f', 'rawvideo', output,
  ]
}

/**
 * A cell (one signature pixel, about 10x15 page pixels on a 971x827 browser viewport) counts as
 * changed when its average grey moved by more than CELL_DELTA levels; a frame is kept when at
 * least MIN_CELLS cells changed. Measured on real `orca screenshot` captures of a sign-in page:
 * idle with a blinking caret and a CSS spinner 0-3 cells; one typed character 4; a typed word
 * 6-9; a toast 54; a navigation 4500+.
 */
export const CELL_DELTA = 6
export const MIN_CELLS = 5

export function changedCells(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY
  let n = 0
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > CELL_DELTA) n++
  return n
}

/** Whether a new signature differs visibly from the last kept one (`null`: nothing kept yet). */
export function visiblyChanged(last: Uint8Array | null, next: Uint8Array): boolean {
  return last === null || changedCells(last, next) >= MIN_CELLS
}
