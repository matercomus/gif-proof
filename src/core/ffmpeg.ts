// Internal to the proof store: pure builders for every ffmpeg call, so tests can assert the
// exact arguments. Every call runs with `cwd` set to the session folder and names its files
// relative to it, so no path is ever interpolated into a filter string.

/** Background of the caption bar and of the padding added when frame sizes differ. */
export const BAR_COLOR = '0x16181d'
export const TEXT_COLOR = '0xf2f4f8'
export const MUTED_COLOR = '0xa4abb8'

/** The image-sequence pattern frames are stored under, relative to the session folder. */
export const FRAME_PATTERN = 'frame-%03d.png'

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

/** `02 · Clicked login`, cut with an ellipsis so it never runs into the time on the right. */
export function captionLeftText(step: number, label: string | null, width: number): string {
  const num = String(step).padStart(2, '0')
  const clean = (label ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) return num
  const { fontSize, pad } = captionLayout(width)
  // Room left of the time ("HH:MM:SS" is ~8 chars), at a conservative 0.6em per character.
  const timeWidth = 8 * fontSize * 0.6
  const maxChars = Math.max(4, Math.floor((width - 3 * pad - timeWidth) / (fontSize * 0.6)) - num.length - 3)
  const chars = Array.from(clean)
  const text = chars.length > maxChars ? chars.slice(0, maxChars - 1).join('').trimEnd() + '…' : clean
  return `${num} · ${text}`
}

export function clockText(at: number): string {
  const d = new Date(at)
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
}

/**
 * Pads a bar below the screenshot (the page is never covered) and draws the step text on the
 * left and the time on the right. Text comes from files (`textfile=`, `expansion=none`), so a
 * label is never parsed as filter syntax.
 */
export function captionArgs(o: {
  input: string
  output: string
  leftFile: string
  rightFile: string
  width: number
}): string[] {
  const { fontSize, bar, pad } = captionLayout(o.width)
  // y_align=font places every line on the same font box, so the baseline does not jump with
  // the glyphs a label happens to contain.
  const y = `h-${bar}+(${bar}-lh)/2`
  const common = `fontsize=${fontSize}:expansion=none:y_align=font:y=${y}`
  const filter = [
    `pad=iw:ih+${bar}:0:0:color=${BAR_COLOR}`,
    `drawtext=textfile=${o.leftFile}:${common}:fontcolor=${TEXT_COLOR}:x=${pad}`,
    `drawtext=textfile=${o.rightFile}:${common}:fontcolor=${MUTED_COLOR}:x=w-tw-${pad}`,
  ].join(',')
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', o.input, '-vf', filter, '-frames:v', '1', '-update', '1', o.output]
}

/** Converts any image ffmpeg reads into a PNG. */
export function toPngArgs(input: string, output: string): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', '-update', '1', '-f', 'image2', '-c:v', 'png', output]
}

/**
 * Fits a frame inside the first frame's size (lanczos), centred on the bar colour. Run once per
 * odd-sized frame before encoding: a filter graph that meets a size change mid-stream either
 * fails (paletteuse) or leaves stale pixels from the previous frame.
 */
export function normalizeArgs(o: { input: string; output: string; width: number; height: number }): string[] {
  const { width: w, height: h } = o
  const filter = `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${BAR_COLOR},setsar=1`
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', o.input, '-vf', filter, '-frames:v', '1', '-update', '1', o.output]
}

function inputArgs(fps: number): string[] {
  return ['-framerate', String(fps), '-start_number', '1', '-i', FRAME_PATTERN]
}

/**
 * Pass 1: one palette for the whole GIF. `stats_mode=full` weighs every pixel of every frame,
 * which keeps the few colours UI text and borders use instead of spending the palette on one
 * frame's gradients.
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

/**
 * Pass 2: maps frames onto the palette. `sierra2_4a` error diffusion avoids banding in
 * gradients and photos while staying finer than bayer's cross-hatch on text;
 * `diff_mode=rectangle` re-dithers only the changed region, so static UI stays pixel-identical
 * between frames (no shimmer, smaller file).
 */
export function gifArgs(o: { fps: number; palette: string; output: string }): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...inputArgs(o.fps),
    '-i', o.palette,
    '-filter_complex', '[0:v][1:v]paletteuse=dither=sierra2_4a:diff_mode=rectangle',
    '-loop', '0', '-final_delay', String(finalDelayCs(o.fps)),
    '-f', 'gif', o.output,
  ]
}

export function installHint(platform: string = process.platform): string {
  const env = 'or point ORCA_GIF_PROOF_FFMPEG at an ffmpeg binary'
  if (platform === 'darwin') return `Install ffmpeg: brew install ffmpeg (${env}).`
  if (platform === 'win32') return `Install ffmpeg: winget install ffmpeg (${env}).`
  return `Install ffmpeg: sudo dnf install ffmpeg (Fedora) or sudo apt install ffmpeg (Debian, Ubuntu) (${env}).`
}

export function drawtextHint(platform: string = process.platform): string {
  return `This ffmpeg has no drawtext filter (built without libfreetype), so frames get no caption. ${installHint(platform).replace('Install ffmpeg', 'Install a full ffmpeg build')}`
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
