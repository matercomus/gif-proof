// Internal to the proof store: reading what the pointer did on the recorded page. The recorder
// runs POINTER_SCRIPT through `orca eval` about twice a second. The script installs passive
// listeners once per page and keeps events in sessionStorage, so a click that navigates within
// the same site survives the page load; each call drains what was collected.

import type { PointerEvent } from './types.ts'

/**
 * Installs the listeners when missing, then drains the stored events. `orca click` arrives as
 * trusted mousemove/mousedown/click; `orca fill` raises no key events, so typing is read from
 * `input` and placed at the centre of the field. Mouse moves are thinned in the page (one per
 * 100 ms) so a human's hundreds of moves do not flood the store.
 */
export const POINTER_SCRIPT = `(()=>{const K='__gp';
if(!window.__gp){window.__gp=1;let lm=0;
const push=(o)=>{try{const a=JSON.parse(sessionStorage.getItem(K)||'[]');a.push(o);sessionStorage.setItem(K,JSON.stringify(a.slice(-300)))}catch(_){}};
const o={capture:true,passive:true};
addEventListener('mousemove',(e)=>{const t=Date.now();if(t-lm<100)return;lm=t;push({k:'move',x:e.clientX,y:e.clientY,t})},o);
addEventListener('click',(e)=>push({k:'click',x:e.clientX,y:e.clientY,t:Date.now()}),o);
addEventListener('wheel',(e)=>push({k:'scroll',x:e.clientX,y:e.clientY,t:Date.now()}),o);
addEventListener('input',(e)=>{const n=e.target;if(!n||!n.getBoundingClientRect)return;const r=n.getBoundingClientRect();push({k:'input',x:r.left+r.width/2,y:r.top+r.height/2,t:Date.now()})},o);}
let ev=[];try{ev=JSON.parse(sessionStorage.getItem(K)||'[]');sessionStorage.removeItem(K)}catch(_){}
return JSON.stringify({w:innerWidth,h:innerHeight,now:Date.now(),ev});})()`

export function pointerEvalArgs(root: string, page?: string): string[] {
  return ['eval', ...(page ? ['--page', page] : []), '--worktree', `path:${root}`, '--json', '--expression', POINTER_SCRIPT]
}

type RawEvent = { k?: unknown; x?: unknown; y?: unknown; t?: unknown }
const KINDS: Record<string, PointerEvent['kind']> = { move: 'move', click: 'click', input: 'input', scroll: 'scroll' }

/** Clock differences below this are call latency, not a skewed clock. */
const SKEW_MS = 100

/**
 * Reads the `orca eval` reply: `result.result` holds the script's JSON string (or, in other
 * Orca versions, the object itself). `sentAt` and `gotAt` are our clock around the call;
 * when the page's clock differs by more than call latency, events are moved onto ours.
 * Null when the reply is not a pointer drain.
 */
export function parsePointerReply(stdout: string, sentAt: number, gotAt: number): PointerEvent[] | null {
  let v: unknown
  try {
    v = JSON.parse(stdout)
  } catch {
    return null
  }
  const top = v as { ok?: boolean; result?: { result?: unknown; value?: unknown } }
  if (!top || top.ok === false) return null
  let body: unknown = top.result?.result ?? top.result?.value ?? top.result
  for (let i = 0; i < 2 && typeof body === 'string'; i++) {
    try {
      body = JSON.parse(body)
    } catch {
      return null
    }
  }
  const b = body as { w?: unknown; h?: unknown; now?: unknown; ev?: unknown }
  if (!b || typeof b.w !== 'number' || typeof b.h !== 'number' || !Array.isArray(b.ev)) return null
  const mid = (sentAt + gotAt) / 2
  const skew = typeof b.now === 'number' && Math.abs(mid - b.now) > SKEW_MS ? Math.round(mid - b.now) : 0
  const viewport = { width: b.w, height: b.h }
  const out: PointerEvent[] = []
  for (const e of b.ev as RawEvent[]) {
    const kind = typeof e?.k === 'string' ? KINDS[e.k] : undefined
    if (!kind || typeof e.x !== 'number' || typeof e.y !== 'number' || typeof e.t !== 'number') continue
    if (!Number.isFinite(e.x) || !Number.isFinite(e.y) || !Number.isFinite(e.t)) continue
    out.push({ kind, x: Math.round(e.x), y: Math.round(e.y), at: Math.round(e.t + skew), viewport })
  }
  return out
}

/**
 * Keeps what the cursor needs: every click; one move per 250 ms and only when it went
 * somewhere (3 px); one scroll per 250 ms; one input per field per burst of typing (2 s).
 * `prev` is the last event already stored, so thinning continues across drains.
 */
export function thinPointer(events: readonly PointerEvent[], prev: PointerEvent | null = null): PointerEvent[] {
  const out: PointerEvent[] = []
  let lastMove: PointerEvent | null = prev?.kind === 'move' ? prev : null
  let lastScroll: PointerEvent | null = prev?.kind === 'scroll' ? prev : null
  let lastInput: PointerEvent | null = prev?.kind === 'input' ? prev : null
  for (const e of [...events].sort((a, b) => a.at - b.at)) {
    if (e.kind === 'move') {
      if (lastMove && (e.at - lastMove.at < 250 || Math.hypot(e.x - lastMove.x, e.y - lastMove.y) < 3)) continue
      lastMove = e
    } else if (e.kind === 'scroll') {
      if (lastScroll && e.at - lastScroll.at < 250) continue
      lastScroll = e
    } else if (e.kind === 'input') {
      if (lastInput && lastInput.x === e.x && lastInput.y === e.y && e.at - lastInput.at < 2000) {
        lastInput = e
        continue
      }
      lastInput = e
    } else {
      lastInput = null
    }
    out.push(e)
  }
  return out
}
