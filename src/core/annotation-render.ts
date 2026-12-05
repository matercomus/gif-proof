// Render annotations into the captured PNG, before it is committed as a proof frame.
import { copyFile, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Annotation } from './annotations.ts'
import type { CaptureEnv } from './capture.ts'
import { installHint, pngSize } from './ffmpeg.ts'
import { encodePng } from './sprites.ts'
import type { Run } from './types.ts'

type Rect = { left: number; top: number; right: number; bottom: number }
type Size = { width: number; height: number }

/** Round outwards so even partly covered pixels (including a subpixel redaction) are covered. */
function pixelRect(box: NonNullable<Annotation['box']>, { width, height }: Size): Rect {
  const { x, y, width: w, height: h } = box
  if (![x, y, w, h, x + w, y + h].every(Number.isFinite) || w <= 0 || h <= 0) {
    throw new Error('Annotation box must have finite coordinates and positive dimensions')
  }
  const left = Math.max(0, Math.floor(x))
  const top = Math.max(0, Math.floor(y))
  const right = Math.min(width, Math.ceil(x + w))
  const bottom = Math.min(height, Math.ceil(y + h))
  if (left >= right || top >= bottom) throw new Error('Annotation box does not intersect the image')
  return { left, top, right, bottom }
}

function dimOutside(pixels: Buffer, width: number, height: number, rects: Rect[]) {
  if (!rects.length) return
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rects.some(r => x >= r.left && x < r.right && y >= r.top && y < r.bottom)) continue
      const i = (y * width + x) * 4
      // Dim the surrounding pixels only; all spotlight targets remain clear.
      for (let c = 0; c < 3; c++) pixels[i + c] = Math.round(pixels[i + c] * 0.4)
    }
  }
}

function paint(pixels: Buffer, width: number, rect: Rect, kind: 'highlight' | 'outline' | 'redact', color = '#ffeb3b') {
  const { left, top, right, bottom } = rect
  const stroke = Math.max(2, Math.min(6, Math.round(width / 400)))
  const tile = Math.max(4, Math.min(12, Math.round(width / 160)))
  const marker = [1, 3, 5].map(offset => parseInt(color.slice(offset, offset + 2), 16))
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4
      if (kind === 'redact') {
        // Never sample/average the underlying image, even for a single-pixel region.
        // Overwrite RGB *and* alpha (including RGB hidden by fully transparent pixels).
        const tone = (Math.floor((x - left) / tile) + Math.floor((y - top) / tile)) % 2 ? 91 : 47
        pixels[i] = tone
        pixels[i + 1] = tone + 4
        pixels[i + 2] = tone + 9
        pixels[i + 3] = 255
      } else if (kind === 'outline') {
        if (x - left >= stroke && right - x > stroke && y - top >= stroke && bottom - y > stroke) continue
        pixels[i] = 37
        pixels[i + 1] = 99
        pixels[i + 2] = 235
        pixels[i + 3] = 255
      } else {
        // Translucent highlighter pen band over the box, composited over RGBA.
        const alpha = 0.24
        const old = pixels[i + 3] / 255 * (1 - alpha)
        const out = alpha + old
        pixels[i] = Math.round((marker[0] * alpha + pixels[i] * old) / out)
        pixels[i + 1] = Math.round((marker[1] * alpha + pixels[i + 1] * old) / out)
        pixels[i + 2] = Math.round((marker[2] * alpha + pixels[i + 2] * old) / out)
        pixels[i + 3] = Math.round(out * 255)
      }
    }
  }
}

async function runFfmpeg(env: CaptureEnv, dir: string, args: string[]) {
  const res = await env.run(env.ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: dir, timeoutMs: 60_000 })
  if (res.code === 127) throw new Error(`Annotation rendering requires ffmpeg.\n${installHint()}`)
  if (res.code !== 0) {
    if (/no such filter.*drawtext|filter.*drawtext.*not found/i.test(res.stderr)) {
      throw new Error(`Badge and text annotations require ffmpeg with the drawtext filter.\n${installHint()}`)
    }
    // Do not echo ffmpeg diagnostics that might contain a caller's private annotation text.
    throw new Error(`Annotation rendering failed (ffmpeg exit code ${res.code})`)
  }
}

/**
 * Resolve a CJK face and expose it under a generated relative path that is safe inside
 * an FFmpeg filter. Each call owns its scratch directory, so parallel frame preparation
 * never races on a font link. The caller must clean it up after FFmpeg has finished.
 */
export async function prepareDrawtextFont(run: Run, dir: string, text: string): Promise<{ option: string; cleanup?: () => Promise<void> }> {
  // Fontconfig's default Sans may not have CJK glyphs. Prefer a corresponding CJK family
  // when needed, with normal fontconfig fallback on systems with another installed family.
  const cjk = Array.from(text).filter(c => /[\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(c))
  if (!cjk.length) return { option: '' }
  const family = /\p{Script=Hangul}/u.test(text) ? 'Noto Sans CJK KR'
    : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? 'Noto Sans CJK JP' : 'Noto Sans CJK SC'
  // drawtext treats its font option as a family name, not a full Fontconfig pattern.
  // When available, resolve a font with the requisite glyphs using Fontconfig directly.
  // Keep the path out of the filter graph (it could contain spaces, colons or quotes).
  // Include Latin digits and letters too: mixed labels need one face that covers both scripts.
  const charset = [...new Set(Array.from(text).filter(c => !/\s/u.test(c)))].map(c => c.codePointAt(0)!.toString(16)).join(' ')
  const match = await run('fc-match', ['-f', '%{file}', `${family}:charset=${charset}`], { cwd: dir, timeoutMs: 10_000 })
  const source = match.stdout.trim()
  if (match.code === 0 && path.isAbsolute(source)) {
    const scratch = await mkdtemp(path.join(dir, '.drawtext-font-'))
    const target = path.join(scratch, 'face')
    const cleanup = () => rm(scratch, { recursive: true, force: true })
    try {
      try {
        await symlink(source, target)
      } catch {
        // Windows may not grant permission to create symlinks.
        await copyFile(source, target)
      }
      return { option: `:fontfile=${path.basename(scratch)}/face`, cleanup }
    } catch (err) {
      await cleanup()
      throw err
    }
  }
  // No extra mandatory dependency when ffmpeg ships Fontconfig without its CLI.
  return { option: `:font=${family}` }
}

async function labelFilter(env: CaptureEnv, dir: string, a: Annotation, rect: Rect, index: number, size: Size): Promise<string> {
  const text = (a.kind === 'badge' ? String(a.step ?? '') : a.text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  if (!text) throw new Error(`${a.kind} annotation requires ${a.kind === 'badge' ? 'a step' : 'text'}`)
  const file = `label-${index}.txt`
  await writeFile(path.join(dir, file), text, { mode: 0o600 })
  const fontSize = Math.max(12, Math.min(42, Math.round(size.width / 55)))
  const pad = Math.max(3, Math.round(fontSize / 3))
  const pos = a.position ?? 'top-left'
  const x = pos.endsWith('right') ? `${rect.right - pad * 2}-tw` : String(rect.left + pad * 2)
  const y = pos.startsWith('bottom') ? `${rect.bottom - pad * 2}-th` : String(rect.top + pad * 2)
  // Only generated relative filenames, vetted constants and numeric expressions enter the
  // filter. textfile + expansion=none keeps even %, quotes and filter syntax literal.
  // The renderer owns dir and removes it (including font scratch dirs) in its finalizer.
  return `drawtext=textfile=${file}:expansion=none:fontsize=${fontSize}${(await prepareDrawtextFont(env.run, dir, text)).option}` +
    `:fontcolor=white:box=1:boxcolor=${a.kind === 'badge' ? '0x2563eb' : '0x16181d'}:boxborderw=${pad}` +
    `:x='max(${pad},min(${x},w-tw-${pad}))':y='max(${pad},min(${y},h-th-${pad}))'`
}

/**
 * Publish the rendered PNG only after every annotation has succeeded. Standalone callers
 * retain their input on failure; capture-owned staging files may be discarded after decoding.
 * RGB-space painting avoids YUV chroma bleeding and preserves exact neighbouring pixels.
 */
export async function renderAnnotations(
  env: CaptureEnv, png: string, annotations: Annotation[], opts: { discardSource?: boolean } = {}
): Promise<void> {
  if (annotations.length === 0) return
  const input = path.resolve(png)
  const size = pngSize(await readFile(input))
  if (!size || !size.width || !size.height) throw new Error('Cannot annotate an invalid PNG')
  const { width, height } = size
  const entries = annotations.map((a) => {
    if (a.selector && !a.box) throw new Error('Annotation selector has not been resolved to a box')
    if (!a.box && a.kind !== 'text') throw new Error(`${a.kind} annotation requires a box`)
    return { a, rect: a.box ? pixelRect(a.box, size) : { left: 0, top: 0, right: width, bottom: height } }
  })
  const dir = await mkdtemp(path.join(path.dirname(input), '.annotation-'))
  try {
    await runFfmpeg(env, dir, ['-i', input, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pixels.rgba'])
    const pixels = await readFile(path.join(dir, 'pixels.rgba'))
    if (pixels.length !== width * height * 4) throw new Error('Annotation image dimensions changed while decoding')
    await rm(path.join(dir, 'pixels.rgba'))
    // A capture-owned PNG is disposable. Once decoded, do not keep an undecorated
    // copy on disk while painting or invoking slow text/font filters. Standalone
    // callers still get the original unchanged on a rendering failure.
    if (opts.discardSource) await rm(input)
    dimOutside(pixels, width, height, entries.filter(({ a }) => a.kind === 'highlight' && a.style === 'spotlight').map(({ rect }) => rect))
    for (const { a, rect } of entries) {
      if (a.kind === 'outline') paint(pixels, width, rect, 'outline')
      if (a.kind === 'highlight' && a.style !== 'spotlight') {
        const right = rect.left + Math.round((rect.right - rect.left) * (a.progress ?? 1))
        paint(pixels, width, { ...rect, right }, 'highlight', a.color)
      }
    }
    // Always redact before drawing text. Labels may overlap but cannot reveal the original.
    for (const { a, rect } of entries) {
      if (a.kind === 'redact') paint(pixels, width, rect, a.kind)
    }
    const painted = path.join(dir, 'painted.png')
    await writeFile(painted, encodePng(width, height, pixels), { mode: 0o600 })
    const filters: string[] = []
    for (const { a, rect } of entries) {
      if (a.kind === 'badge' || a.kind === 'text') filters.push(await labelFilter(env, dir, a, rect, filters.length, size))
    }
    let output = painted
    if (filters.length) {
      await runFfmpeg(env, dir, ['-i', 'painted.png', '-vf', filters.join(','), '-frames:v', '1', '-pix_fmt', 'rgba', '-update', '1', 'annotated.png'])
      output = path.join(dir, 'annotated.png')
      const result = pngSize(await readFile(output))
      if (result?.width !== width || result.height !== height) throw new Error('Annotation rendering produced an invalid or resized PNG')
    }
    await rename(output, input)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
