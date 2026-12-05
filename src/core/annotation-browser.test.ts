import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { captureAnnotatedBrowser } from './annotation-browser.ts'
import type { Annotation, Box } from './annotations.ts'
import type { CaptureEnv } from './capture.ts'
import { realRun } from './proof-store.ts'
import { encodePng } from './sprites.ts'
import { tempRoot } from './test-helpers.ts'
import type { RunResult } from './types.ts'

const ffmpeg = process.env.ORCA_GIF_PROOF_FFMPEG || 'ffmpeg'
const noFfmpeg = (await realRun(ffmpeg, ['-version'])).code !== 0 && 'ffmpeg unavailable'
const width = 160, height = 120, scale = 1.25
const base = [255, 0, 255, 255]
const redaction: Annotation = { kind: 'redact', selector: '.private' }
interface Marker { x: number; y: number; rows: number; columns: number; cell: number }
interface Snapshot { width: number; height: number; boxes: Box[]; marker?: Marker }
interface Plan { key: string; colors: number[][]; targets: { selector: string; redact: boolean }[] }

const success = (result: unknown): RunResult => ({ code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result }) })
const failure = (): RunResult => ({ code: 1, stderr: '', stdout: JSON.stringify({ ok: false }) })
const evalReply = (value: unknown): RunResult => success({ result: JSON.stringify(value) })

async function fixture(options: { badMarker?: boolean; after?: 'changed' | 'gone'; missing?: boolean; busy?: boolean; noTab?: boolean; switched?: boolean } = {}) {
  const { root, cleanup } = await tempRoot()
  const dest = path.join(root, 'proof.png')
  const source = path.join(root, 'source.png')
  const calls: string[] = []
  const plans: Plan[] = []
  const expressions: string[] = []
  let plan: Plan
  let snapshot: Snapshot
  let tries = 0
  let tabReads = 0
  let x = 12.4
  const env: CaptureEnv = { root, orcaBin: 'orca', ffmpegBin: ffmpeg, pluginKey: 'test',
    run: async (cmd, args, opts) => {
      if (cmd === ffmpeg) return realRun(cmd, args, opts)
      calls.push(args[0])
      if (args[0] === 'tab') return options.noTab ? failure() : success({ tab: { browserPageId: options.switched && tabReads++ > 0 ? 'page2' : 'page1' } })
      assert.equal(args[args.indexOf('--page') + 1], 'page1', 'pin every action to the chosen tab')
      if (args[0] === 'eval') {
        const expression = args[args.indexOf('--expression') + 1]
        if (expression.startsWith('(window[') && expression.endsWith('?.cleanup(), true)')) return evalReply(true)
        if (expression.endsWith('?.verify()')) {
          if (options.after === 'gone') return failure()
          if (options.after === 'changed') return evalReply({ ...snapshot, boxes: [{ ...snapshot.boxes[0], x: 80 }] })
          return evalReply(snapshot)
        }
        expressions.push(expression)
        if (options.missing) return failure()
        if (options.busy && tries++ === 0) return evalReply({ busy: true })
        const offset = expression.lastIndexOf(')({"key":')
        assert.ok(offset > 0)
        plan = JSON.parse(expression.slice(offset + 2, -1))
        plans.push(plan)
        snapshot = {
          width: width / scale, height: height / scale,
          boxes: plan.targets.map((_, i) => ({ x: x + i * 40, y: 10.2, width: 35.4, height: 30.5 })),
        }
        if (plan.targets.some(t => t.redact)) snapshot.marker = { x: Math.ceil(x), y: 11, columns: 4, rows: 3, cell: 6 }
        return evalReply(snapshot)
      }
      assert.equal(args[0], 'screenshot', 'never fall back to a window shot')
      const pixels = Buffer.alloc(width * height * 4)
      const marker = snapshot.marker
      for (let py = 0; py < height; py++) {
        for (let px = 0; px < width; px++) {
          let color = base
          if (marker && !options.badMarker) {
            const col = Math.floor((px / scale - marker.x) / marker.cell)
            const row = Math.floor((py / scale - marker.y) / marker.cell)
            if (col >= 0 && col < marker.columns && row >= 0 && row < marker.rows) {
              color = [...plan.colors[row * marker.columns + col].map(c => c + 9), 255]
            }
          }
          pixels.set(color, (py * width + px) * 4)
        }
      }
      await writeFile(source, encodePng(width, height, pixels))
      return success({ path: source })
    },
  }
  async function output() {
    const raw = path.join(root, 'output.rgba')
    const result = await realRun(ffmpeg, ['-v', 'error', '-y', '-i', dest, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', raw])
    assert.equal(result.code, 0, result.stderr)
    const bytes = await readFile(raw)
    return (px: number, py: number) => Array.from(bytes.subarray((py * width + px) * 4, (py * width + px) * 4 + 4))
  }
  return { root, cleanup, dest, env, calls, plans, expressions, output, move: (left: number) => { x = left } }
}

test('fresh selector geometry scales outwards, masks the marker and overlapping outlines, and accepts bounded color drift', { skip: noFfmpeg }, async t => {
  const f = await fixture({ busy: true })
  t.after(f.cleanup)
  const annotations: Annotation[] = [redaction, { kind: 'outline', selector: '#other' }, { kind: 'outline', box: { x: 16, y: 20, width: 3, height: 3 } }]
  await captureAnnotatedBrowser(f.env, f.dest, annotations)
  let at = await f.output()
  assert.deepEqual(at(14, 13), base)
  assert.deepEqual(at(15, 12), [47, 51, 56, 255])
  assert.ok([47, 91].includes(at(22, 22)[0]))
  assert.deepEqual(at(65, 15), [37, 99, 235, 255])
  assert.deepEqual(at(130, 90), base)
  assert.equal(f.calls.filter(c => c === 'screenshot').length, 1, 'contention waits before taking a screenshot')
  f.move(20.4)
  await captureAnnotatedBrowser(f.env, f.dest, annotations)
  at = await f.output()
  assert.deepEqual(at(15, 12), base)
  assert.deepEqual(at(25, 12), [47, 51, 56, 255])
  assert.notEqual(f.plans[0].key, f.plans[1].key)
  assert.deepEqual((await readdir(f.root)).sort(), ['output.rgba', 'proof.png'])
})

for (const [name, options] of [
  ['wrong screenshot marker', { badMarker: true }],
  ['reflow after screenshot', { after: 'changed' }],
  ['navigation after screenshot', { after: 'gone' }],
  ['active tab changed', { switched: true }],
  ['selector missing', { missing: true }],
  ['no browser tab', { noTab: true }],
] as const) {
  test(`fails closed and leaves no unsafe files: ${name}`, { skip: noFfmpeg }, async t => {
    const f = await fixture(options)
    t.after(f.cleanup)
    await assert.rejects(captureAnnotatedBrowser(f.env, f.dest, [redaction]))
    assert.deepEqual(await readdir(f.root), [])
    assert.ok(!f.calls.includes('plugin'))
    if ('missing' in options || 'noTab' in options) assert.ok(!f.calls.includes('screenshot'))
    else assert.ok(f.calls.includes('screenshot'))
    if (!('noTab' in options)) assert.equal(f.calls.at(-1), 'eval', 'cleanup is attempted')
  })
}

const chrome = process.env.ORCA_GIF_PROOF_TEST_CHROME || 'google-chrome'
const noChrome = (await realRun(chrome, ['--version'])).code !== 0 && 'Chrome unavailable'
test('actual browser DOM concealment keeps a focused input hittable and restores overlapping styles; a new match hides the sentinel', { skip: noChrome || noFfmpeg }, async t => {
  const f = await fixture()
  t.after(f.cleanup)
  await captureAnnotatedBrowser(f.env, f.dest, [redaction, { kind: 'redact', selector: '#input' }])
  const expression = f.expressions[0]
  const plan = f.plans[0]
  await captureAnnotatedBrowser(f.env, f.dest, [{ kind: 'outline', selector: '#input' }])
  const publicExpression = f.expressions[1]
  const publicPlan = f.plans[1]
  const html = path.join(f.root, 'dom.html')
  await writeFile(html, `<!doctype html><style>input { width:150px;height:40px; } </style>
    <input id="input" class="private" style="opacity:.7!important;transition-property:color">
    <input id="other"><pre id="result"></pre>
    <script>
    const input=document.getElementById('input'), other=document.getElementById('other');
    const original=input.style.cssText;
    const assert=(condition,label)=>{if(!condition)throw Error(label)};
    try {
      input.focus();
      const snapshot=(0,eval)(${JSON.stringify(expression)});
      const state=window[${JSON.stringify(plan.key)}];
      assert(getComputedStyle(input).opacity==='0','opacity hidden');
      assert(document.activeElement===input,'keeps focus');
      const rect=input.getBoundingClientRect();
      assert(document.elementFromPoint(rect.left+10,rect.top+10)===input,'input remains hittable');
      assert((0,eval)(${JSON.stringify(expression)}).busy===true,'lease busy');
      other.className='private';
      assert(getComputedStyle(document.getElementById(${JSON.stringify(plan.key)})).display==='none','paint-time selector membership guard');
      state.cleanup();
      assert(input.style.cssText===original,'original style restored');
      assert(document.activeElement===input,'focus restored');
      assert(!window.__orcaGifProofAnnotationLease,'lease released');
      const publicSnapshot=(0,eval)(${JSON.stringify(publicExpression)});
      const publicState=window[${JSON.stringify(publicPlan.key)}];
      other.setAttribute('data-unrelated','updated');
      assert(JSON.stringify(publicState.verify())===JSON.stringify(publicSnapshot),'public targeting ignores unrelated changes');
      publicState.cleanup();
      document.getElementById('result').textContent='PASS DOM';
    } catch(error) { document.getElementById('result').textContent=error.message; }
    </script>`)
  const result = await realRun(chrome, ['--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    `--user-data-dir=${path.join(f.root, 'chrome')}`, '--dump-dom', pathToFileURL(html).href], { timeoutMs: 20_000 })
  assert.equal(result.code, 0, result.stderr)
  assert.equal(result.stdout.match(/<pre id="result">([^<]+)<\/pre>/)?.[1], 'PASS DOM')
})
