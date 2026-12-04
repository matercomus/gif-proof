// The GIF Proofs panel: draws PanelState from the worker and turns presses into requests.
// Formatting and state -> view live in view.ts (pure, tested); this file is the DOM.
import type { PanelState, ProofCard } from '../protocol.ts'
import { autoplays, cardOf, errorSentence, joinChunks, parseError, plural, recordsWindow, viewOf, type CardView, type Header } from './view.ts'

/** `code`: text to show selectable under a card (the copy fallback). */
type Result = { ok: boolean; detail: string; code?: string }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const els = {
  header: $('header'),
  wsName: $('ws-name'),
  wsBranch: $('ws-branch'),
  pinned: $('pinned'),
  record: $('record'),
  ffmpeg: $('ffmpeg'),
  ffmpegHint: $('ffmpeg-hint'),
  banner: $('rec-banner'),
  recTitle: $('rec-title'),
  recNewest: $('rec-newest'),
  idleNote: $('idle-note'),
  videoOpt: $('video-opt'),
  video: $<HTMLInputElement>('video'),
  videoNote: $('video-note'),
  videoOff: $('video-off'),
  recAdd: $('rec-add'),
  stopExport: $('stop-export'),
  recLast: $('rec-last'),
  controls: $('rec-controls'),
  idle: $('rec-idle'),
  active: $('rec-active'),
  discardConfirm: $('discard-confirm'),
  discardQ: $('discard-q'),
  captionWarn: $('caption-warn'),
  label: $<HTMLInputElement>('label'),
  recStatus: $('rec-status'),
  body: $('body'),
  announce: $('announce')
}

const locale = orca.locale || undefined
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')

let state: PanelState | null = null
let loadError: string | null = null
let confirmingDiscard = false
const confirmingDelete = new Set<string>()
/** Requests in flight, by control key, so the pressed control shows busy. */
const busy = new Set<string>()

// ----- requests -------------------------------------------------------------------------------

const target = () => (state?.workspace ? { workspaceId: state.workspace.id } : {})

let refreshing: Promise<void> | null = null
let refreshAgain = false
let freshAgain = false

/**
 * Fetches state; overlapping calls coalesce into one more fetch after the current one.
 * `fresh` re-runs the worker's ffmpeg check instead of its cached answer (Check again).
 */
function refresh(fresh = false): Promise<void> {
  if (fresh) freshAgain = true
  if (refreshing) {
    refreshAgain = true
    return refreshing.then(() => (freshAgain ? refresh() : undefined))
  }
  refreshing = (async () => {
    do {
      refreshAgain = false
      const wantFresh = freshAgain
      freshAgain = false
      try {
        // No workspaceId: the worker picks the pinned or focused workspace, so focus moves follow.
        setState(await orca.plugin.request('proofs.state', wantFresh ? { fresh: true } : {}))
        loadError = null
      } catch (err) {
        loadError = errorSentence(parseError(err), 'Loading proofs')
      }
      render()
    } while (refreshAgain)
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

function setState(next: PanelState): void {
  const prevWs = state?.workspace?.id
  state = next
  if (prevWs !== next.workspace?.id) {
    confirmingDiscard = false
    confirmingDelete.clear()
    setRecStatus('')
  }
  if (!next.active) confirmingDiscard = false
  for (const id of [...confirmingDelete]) if (!next.proofs.some((p) => p.id === id)) confirmingDelete.delete(id)
}

async function run(key: string, doing: string, fn: () => Promise<Result>, report: (r: Result) => void): Promise<Result> {
  busy.add(key)
  render()
  let result: Result
  try {
    result = await fn()
  } catch (err) {
    const e = parseError(err)
    result = { ok: false, detail: `${e.code}: ${errorSentence(e, doing)}` }
  } finally {
    busy.delete(key)
  }
  report(result)
  render()
  return result
}

function humanDetail(r: Result): string {
  return r.ok ? r.detail : r.detail.replace(/^[a-z_]+: /, '')
}

let statusTimer: ReturnType<typeof setTimeout> | null = null
/** Progress and errors stay until the next action; a success clears itself after a moment. */
function setRecStatus(text: string, isError = false, fades = false): void {
  if (statusTimer) clearTimeout(statusTimer)
  statusTimer = null
  els.recStatus.textContent = text
  els.recStatus.classList.toggle('err', isError)
  // While the Orca window is recorded the panel holds still, so the line stays until the next action.
  if (fades && text && !recordsWindow(state?.active ?? null)) statusTimer = setTimeout(() => setRecStatus(''), 6000)
}

const recReport = (r: Result) => setRecStatus(humanDetail(r), !r.ok, r.ok)

// ----- actions (one per data-control) --------------------------------------------------------

function nextLabel(): string | undefined {
  const v = els.label.value.trim()
  return v ? v : undefined
}

/** One explicit frame; it starts a manual session when none records. */
async function addFrame(): Promise<Result> {
  setRecStatus('Capturing a frame…')
  return run('add-frame', 'Capturing a frame', async () => {
    const label = nextLabel()
    const out = await orca.plugin.request('proofs.snap', { ...target(), ...(label ? { label } : {}) })
    setState(out)
    els.label.value = ''
    const n = out.active?.frames.length ?? 0
    const warn = out.warnings.length ? ` ${out.warnings.join(' ')}` : ''
    return { ok: true, detail: `Frame ${n} captured${label ? `: ${label}` : ''}.${warn}` }
  }, recReport)
}

const actions: Record<string, (el: HTMLElement) => Promise<Result>> = {
  record: async () => {
    // The checkbox only counts while it is offered (screen recording works here).
    const video = !els.videoOpt.hidden && els.video.checked
    setRecStatus(video ? 'Starting the recorder and the video…' : 'Starting the recorder…')
    const r = await run('record', 'Starting the recording', async () => {
      const out = await orca.plugin.request('proofs.start', { ...target(), auto: true, ...(video ? { video: true } : {}) })
      setState(out)
      const a = out.active
      const detail = a?.video
        ? 'Recording video of the Orca window.'
        : a?.recorder
          ? 'Recording: a frame is kept whenever the screen changes.'
          : 'Recording started.'
      return { ok: true, detail }
    }, recReport)
    if (r.ok) focusControl('stop-export')
    return r
  },
  'add-frame': () => addFrame(),
  'stop-export': async (el) => {
    // aria-disabled (not disabled) until the first frame, so focus can rest here after Record.
    if (el.getAttribute('aria-disabled') === 'true') {
      const r = { ok: false, detail: `no_frames: ${errorSentence({ code: 'no_frames', message: '' }, 'Exporting')}` }
      recReport(r)
      return r
    }
    setRecStatus(state?.active?.recorder ? 'Stopping and exporting the GIF…' : 'Exporting the GIF…')
    let warned = false
    const r = await run('stop-export', 'Exporting the GIF', async () => {
      const out = await orca.plugin.request('proofs.finish', target())
      setState(out)
      const proof = out.proofs.find((p) => p.id === out.proofId)
      const warnings = Array.isArray(out.warnings) ? out.warnings : []
      warned = warnings.length > 0
      const saved = `Saved ${out.proofId}.gif${proof?.video ? ' and its video' : ''}${proof ? ` (${plural(proof.frameCount, 'frame')})` : ''}.`
      return { ok: true, detail: [saved, ...warnings].join(' ') }
    }, (res) => setRecStatus(humanDetail(res), !res.ok, res.ok && !warned)) // a warning stays until the next action
    if (r.ok) focusControl('record')
    return r
  },
  discard: async () => {
    confirmingDiscard = true
    render()
    focusControl('discard-cancel')
    return { ok: true, detail: 'Asking to confirm the discard.' }
  },
  'discard-cancel': async () => {
    confirmingDiscard = false
    render()
    focusControl('discard')
    return { ok: true, detail: 'Kept the recording.' }
  },
  'discard-confirm': async () => {
    const r = await run('discard-confirm', 'Discarding the recording', async () => {
      const frames = state?.active?.frames.length ?? 0
      setState(await orca.plugin.request('proofs.cancel', target()))
      confirmingDiscard = false
      return { ok: true, detail: `Discarded the recording (${plural(frames, 'frame')}).` }
    }, recReport)
    if (r.ok) focusControl('record')
    return r
  },
  recheck: () =>
    run('recheck', 'Checking for ffmpeg', async () => {
      await refresh(true)
      const ok = state?.preflight?.ffmpeg.ok
      return { ok: true, detail: ok ? 'ffmpeg found.' : 'ffmpeg is still missing.' }
    }, recReport),
  retry: () =>
    run('retry', 'Loading proofs', async () => {
      await refresh()
      if (loadError) return { ok: false, detail: loadError }
      return { ok: true, detail: 'Loaded.' }
    }, () => {}),
  copy: (el) => {
    const id = el.dataset.proofId!
    return run(`copy:${id}`, 'Copying', async () => {
      const proof = proofById(id)
      const text = cardOf(proof, Date.now(), locale).markdown
      let via = 'clipboard'
      try {
        if (state?.debug.noClipboard) throw new Error('debug: no clipboard')
        await navigator.clipboard.writeText(text)
      } catch {
        const out = await orca.plugin.request('proofs.copy', { text })
        if (!out.copied) return { ok: false, detail: 'No clipboard tool found (wl-copy, xclip or xsel). Select and copy this:', code: text }
        via = out.tool ?? 'system clipboard'
      }
      flash(el, 'Copied')
      return { ok: true, detail: `Copied via ${via}: ${text}` }
    }, (r) => cardReport(id, r, false))
  },
  open: (el) => openProof(el.dataset.proofId!, 'open'),
  // The picture itself: opens the GIF full size in an editor tab.
  view: (el) => openProof(el.dataset.proofId!, 'view'),
  delete: async (el) => {
    const id = el.dataset.proofId!
    confirmingDelete.add(id)
    render()
    focusControl('delete-cancel', id)
    return { ok: true, detail: `Asking to confirm deleting ${id}.` }
  },
  'delete-cancel': async (el) => {
    const id = el.dataset.proofId!
    confirmingDelete.delete(id)
    render()
    focusControl('delete', id)
    return { ok: true, detail: `Kept ${id}.` }
  },
  'delete-confirm': async (el) => {
    const id = el.dataset.proofId!
    const before = state?.proofs.map((p) => p.id) ?? []
    const at = before.indexOf(id)
    const r = await run(`delete-confirm:${id}`, 'Deleting the proof', async () => {
      setState(await orca.plugin.request('proofs.delete', { ...target(), id }))
      confirmingDelete.delete(id)
      announce(`Deleted ${id}.gif.`)
      return { ok: true, detail: `Deleted ${id}.` }
    }, (r) => {
      if (!r.ok) cardReport(id, r, true)
    })
    if (r.ok) {
      // Focus the card that took its place (the next one, else the one before), else Record.
      const left = state?.proofs.map((p) => p.id) ?? []
      const next = before.slice(at + 1).find((x) => left.includes(x)) ?? before.slice(0, Math.max(at, 0)).reverse().find((x) => left.includes(x))
      if (next) focusControl('copy', next)
      else focusControl('record')
    }
    return r
  },
  play: async (el) => setPlaying(el, true),
  pause: async (el) => setPlaying(el, false)
}

async function openProof(id: string, key: string): Promise<Result> {
  return run(`${key}:${id}`, 'Opening the GIF', async () => {
    await orca.plugin.request('proofs.open', { ...target(), id })
    return { ok: true, detail: `Opened ${id}.gif in an editor tab.` }
  }, (r) => cardReport(id, r, false))
}

/** Play or pause one GIF; the new control takes focus when the old one had it. */
async function setPlaying(el: HTMLElement, on: boolean): Promise<Result> {
  const id = el.dataset.proofId!
  if (on) {
    userPlay.add(id)
    userPause.delete(id)
  } else {
    userPause.add(id)
    userPlay.delete(id)
  }
  if (el.contains(document.activeElement) || el === document.activeElement) refocusPlay = id
  render()
  return { ok: true, detail: `${on ? 'Playing' : 'Paused'} ${id}.` }
}

function proofById(id: string): ProofCard {
  const proof = state?.proofs.find((p) => p.id === id)
  if (!proof) throw new Error(`not_found: ${id} is no longer in this workspace.`)
  return proof
}

function announce(text: string): void {
  els.announce.textContent = ''
  requestAnimationFrame(() => (els.announce.textContent = text))
}

function focusControl(control: string, proofId?: string): void {
  const sel = `[data-control="${control}"]${proofId ? `[data-proof-id="${CSS.escape(proofId)}"]` : ''}`
  ;(document.querySelector(sel) as HTMLElement | null)?.focus()
}

/** Shows a confirmation on the button for a moment without changing its width. */
function flash(el: HTMLElement, text: string): void {
  const original = el.dataset.label ?? el.textContent ?? ''
  el.dataset.label = original
  el.style.minWidth = `${el.getBoundingClientRect().width}px`
  el.textContent = text
  setTimeout(() => {
    el.textContent = original
    el.style.minWidth = ''
  }, 1500)
}

const cardStatus = new Map<string, { text: string; err: boolean; code?: string }>()
function cardReport(id: string, r: Result, err: boolean): void {
  if (r.ok && !err) {
    cardStatus.delete(id)
    // "Copied via wl-copy: ![…](…)" is announced as "Copied via wl-copy."
    announce(`${r.detail.split(':')[0].replace(/[.!?]+$/, '')}.`)
  } else cardStatus.set(id, { text: humanDetail(r), err: true, ...(r.code ? { code: r.code } : {}) })
}

/** The last action a click started, so `debug.press` can wait for it. */
let lastAction: Promise<Result> | null = null

document.addEventListener('click', (ev) => {
  const el = (ev.target as Element | null)?.closest<HTMLElement>('button[data-control]')
  if (!el || (el as HTMLButtonElement).disabled) return
  const fn = actions[el.dataset.control ?? '']
  if (!fn) return
  lastAction = fn(el).catch((err) => ({ ok: false, detail: String((err as Error)?.message ?? err) }))
})

els.video.addEventListener('change', () => render())

els.label.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter') return
  ev.preventDefault()
  document.querySelector<HTMLButtonElement>('button[data-control="add-frame"]')?.click()
})

// ----- debug.press driver ---------------------------------------------------------------------

function isShown(el: HTMLElement): boolean {
  return !el.closest('[hidden]') && el.getClientRects().length > 0
}

function screenName(): string {
  if (loadError && !state) return 'error'
  if (!state) return 'loading'
  const v = viewOf(state, Date.now(), locale)
  return v.record.kind === 'hidden' ? v.body.kind : `${v.record.kind}, ${v.body.kind}`
}

orca.plugin.on('debug.press', async ({ nonce, control, proofId, label }) => {
  const { go } = await orca.plugin.request('debug.claim', { nonce })
  if (!go) return
  let result: Result
  try {
    // A panel that just opened answers once its first state is in.
    if (!state) await refresh()
    if (typeof label === 'string') els.label.value = label
    if (control === 'top') {
      // Not a button: scrolls the panel to its header, for screenshots.
      window.scrollTo(0, 0)
      await orca.plugin.request('debug.result', { nonce, ok: true, detail: `Scrolled to the top (screen: ${screenName()}).` })
      return
    }
    const which = `[data-control="${CSS.escape(control)}"]${proofId ? `[data-proof-id="${CSS.escape(proofId)}"]` : ''}`
    // Buttons, and the video checkbox (a press toggles it).
    const sel = `button${which}, input[type="checkbox"]${which}`
    const el = [...document.querySelectorAll<HTMLButtonElement>(sel)].find(isShown)
    if (!el) {
      result = { ok: false, detail: `No "${control}" control is showing${proofId ? ` for ${proofId}` : ''} (screen: ${screenName()}).` }
    } else if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      result = { ok: false, detail: `"${control}" is disabled right now (screen: ${screenName()}).` }
    } else {
      lastAction = null
      el.click()
      const started = lastAction as Promise<Result> | null
      const box = el instanceof HTMLInputElement ? `${control} is now ${el.checked ? 'checked' : 'unchecked'}.` : null
      result = started ? await started : { ok: true, detail: box ?? 'Clicked; it started no request.' }
    }
  } catch (err) {
    result = { ok: false, detail: String((err as Error)?.message ?? err) }
  }
  await orca.plugin.request('debug.result', { nonce, ...result })
})

// ----- GIF bytes --------------------------------------------------------------------------------

/** Blob URLs by `cacheKey` (GIFs) and `cacheKey|video` (MP4s), so a redraw or a scroll never refetches. */
const gifCache = new Map<string, Promise<string>>()
/** Proofs whose MP4 would not load or play: their cards show the GIF instead, without a word. */
const videoFailed = new Set<string>()
/** Plays and pauses people chose; without one, only the newest proof plays (and none under reduced motion). */
const userPlay = new Set<string>()
const userPause = new Set<string>()
/** A play/pause control had focus; its replacement takes it. */
let refocusPlay: string | null = null

function isPlaying(id: string): boolean {
  // While the Orca window is recorded, a moving GIF here would become frames: everything holds still.
  if (recordsWindow(state?.active ?? null)) return false
  if (userPause.has(id)) return false
  if (userPlay.has(id)) return true
  return !reducedMotion.matches && autoplays(state?.proofs ?? [], id)
}

/** The proof's GIF, or its MP4 with `kind: 'video'`, fetched in pieces into a blob URL. */
function loadGif(card: CardView, kind: 'gif' | 'video' = 'gif'): Promise<string> {
  const key = kind === 'video' ? `${card.cacheKey}|video` : card.cacheKey
  let url = gifCache.get(key)
  if (!url) {
    const workspaceId = state?.workspace?.id
    url = (async () => {
      const chunks: string[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const piece: { b64: string; next: number | null } = await orca.plugin.request('proofs.read', {
          ...(workspaceId ? { workspaceId } : {}),
          id: card.id,
          offset,
          ...(kind === 'video' ? { kind } : {})
        })
        chunks.push(piece.b64)
        offset = piece.next
      }
      return URL.createObjectURL(new Blob([joinChunks(chunks) as BlobPart], { type: kind === 'video' ? 'video/mp4' : 'image/gif' }))
    })()
    url.catch(() => gifCache.delete(key))
    gifCache.set(key, url)
  }
  return url
}

function dropStaleGifs(): void {
  const live = new Set((state?.proofs ?? []).map((p) => cardOf(p, 0).cacheKey))
  for (const [key, url] of gifCache) {
    if (live.has(key.replace(/\|video$/, ''))) continue
    gifCache.delete(key)
    url.then((u) => URL.revokeObjectURL(u)).catch(() => {})
  }
}

const observer = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const media = entry.target as HTMLElement
      observer.unobserve(media)
      media.dataset.want = '1'
      fillMedia(media)
    }
  },
  { rootMargin: '200px 0px' }
)

/** Draws a card's image box: placeholder, the video or GIF, its first frame (paused), or an error. */
function fillMedia(media: HTMLElement): void {
  const id = media.dataset.proofId!
  const proof = state?.proofs.find((p) => p.id === id)
  if (!proof || !media.dataset.want) return
  const card = cardOf(proof, Date.now(), locale)
  const still = !isPlaying(id)
  const asVideo = card.video && !videoFailed.has(card.cacheKey)
  const mode = `${card.cacheKey}|${asVideo ? 'video' : 'gif'}|${still ? 'still' : 'play'}`
  if (media.dataset.mode === mode) return
  media.dataset.mode = mode
  if (asVideo) return fillVideo(media, card, still, mode)
  if (!media.querySelector('img, canvas, video')) media.replaceChildren(msg('Loading GIF…'))
  loadGif(card).then(
    (url) => {
      if (media.dataset.mode !== mode) return
      const img = new Image()
      img.alt = card.alt
      img.decoding = 'async'
      img.onload = () => {
        if (media.dataset.mode !== mode) return
        let picture: HTMLElement = img
        if (still) {
          // Paused: the first frame, drawn once.
          const canvas = document.createElement('canvas')
          canvas.width = img.naturalWidth
          canvas.height = img.naturalHeight
          canvas.getContext('2d')?.drawImage(img, 0, 0)
          canvas.setAttribute('role', 'img')
          canvas.setAttribute('aria-label', `${card.alt} (paused)`)
          picture = canvas
        }
        showPicture(media, card, picture, still)
      }
      img.onerror = () => mediaError(media, 'This file is not a readable GIF.')
      img.src = url
    },
    (err) => mediaError(media, errorSentence(parseError(err), 'Loading the GIF'))
  )
}

/** The picture inside the button that opens the GIF full size, with Play or Pause on top. */
function showPicture(media: HTMLElement, card: CardView, picture: HTMLElement, still: boolean, what = 'GIF'): void {
  const open = button('', 'media-open', 'view', card.id)
  open.setAttribute('aria-label', `Open ${card.title} full size`)
  open.title = 'Open full size'
  open.append(picture)
  const ctl = playButton(card.id, still ? 'play' : 'pause', what)
  media.replaceChildren(open, ctl)
  if (refocusPlay === card.id) {
    refocusPlay = null
    ctl.focus()
  }
}

/**
 * The proof's MP4, muted and looping; paused on its first frame unless it plays. Anything that
 * goes wrong (fetch, decode, play) falls back to the GIF, silently.
 */
function fillVideo(media: HTMLElement, card: CardView, still: boolean, mode: string): void {
  const fallBack = () => {
    if (media.dataset.mode !== mode) return
    videoFailed.add(card.cacheKey)
    media.dataset.mode = ''
    fillMedia(media)
  }
  if (!media.querySelector('img, canvas, video')) media.replaceChildren(msg('Loading video…'))
  loadGif(card, 'video').then((url) => {
    if (media.dataset.mode !== mode) return
    const v = document.createElement('video')
    v.muted = true
    v.loop = true
    v.playsInline = true
    v.setAttribute('playsinline', '')
    v.preload = 'auto'
    v.disablePictureInPicture = true
    v.setAttribute('aria-label', still ? `${card.alt} (paused)` : card.alt)
    v.onerror = fallBack
    v.addEventListener(
      'loadeddata',
      () => {
        if (media.dataset.mode !== mode) return
        showPicture(media, card, v, still, 'video')
        if (!still)
          v.play().catch((err: unknown) => {
            // AbortError: a newer redraw paused it on purpose.
            if ((err as { name?: string })?.name !== 'AbortError') fallBack()
          })
      },
      { once: true }
    )
    v.src = url
  }, fallBack)
}

function playButton(id: string, control: 'play' | 'pause', what = 'GIF'): HTMLButtonElement {
  const b = button(control === 'play' ? '▶ Play' : '❚❚ Pause', 'play', control, id)
  b.setAttribute('aria-label', control === 'play' ? `Play ${what}` : `Pause ${what}`)
  return b
}

function mediaError(media: HTMLElement, text: string): void {
  media.dataset.mode = ''
  const box = msg(`Couldn't show the GIF. ${text}`)
  const retry = button('Retry', 'btn ghost', 'reload-gif', media.dataset.proofId!)
  retry.addEventListener('click', () => fillMedia(media))
  const wrap = document.createElement('div')
  wrap.className = 'msg'
  wrap.style.alignItems = 'center'
  wrap.append(box, retry)
  media.replaceChildren(wrap)
}

// ----- drawing -----------------------------------------------------------------------------------

function msg(text: string): HTMLElement {
  const p = document.createElement('p')
  p.className = 'media-msg'
  p.textContent = text
  return p
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function button(text: string, cls: string, control: string, proofId?: string): HTMLButtonElement {
  const b = el('button', cls, text)
  b.type = 'button'
  b.dataset.control = control
  if (proofId) b.dataset.proofId = proofId
  return b
}

function setBusy(b: HTMLButtonElement, key: string, anyBusy: boolean): void {
  const mine = busy.has(key)
  b.disabled = anyBusy
  if (mine) b.setAttribute('aria-busy', 'true')
  else b.removeAttribute('aria-busy')
}

/** The clock the panel draws with; frozen while the Orca window is recorded, so "3 min ago" holds still. */
let frozenNow: number | null = null
/** The banner's mode last drawn, to announce a recorder that stopped by itself. */
let lastMode: string | null = null
let ticks = false

function render(): void {
  els.body.removeAttribute('aria-busy')

  if (!state) {
    els.header.hidden = true
    els.record.hidden = true
    if (loadError) drawError(loadError)
    return
  }
  if (recordsWindow(state.active)) frozenNow ??= Date.now()
  else frozenNow = null
  const now = frozenNow ?? Date.now()
  const view = viewOf(state, now, locale)

  // Header
  els.header.hidden = !view.header
  if (view.header) {
    els.wsName.textContent = view.header.title
    els.wsName.title = view.header.title
    els.wsBranch.textContent = view.header.branch ?? 'Folder, no Git branch'
    els.wsBranch.classList.toggle('plain', !view.header.branch)
    els.wsBranch.title = view.header.branch ?? ''
    els.pinned.hidden = !view.header.pinned
  }

  // Record area
  const r = view.record
  els.record.hidden = r.kind === 'hidden'
  els.ffmpeg.hidden = r.kind !== 'ffmpeg-missing'
  els.controls.hidden = r.kind === 'ffmpeg-missing' || r.kind === 'hidden'
  if (r.kind === 'ffmpeg-missing') els.ffmpegHint.textContent = r.hint
  const recording = r.kind === 'recording'
  els.banner.hidden = !recording
  els.idle.hidden = recording
  els.active.hidden = !recording || confirmingDiscard
  els.discardConfirm.hidden = !recording || !confirmingDiscard
  els.recAdd.hidden = !recording
  if (r.kind === 'idle') els.idleNote.textContent = r.note
  const videoOption = r.kind === 'idle' && r.videoOption
  els.videoOpt.hidden = !videoOption
  // Checked, the video note replaces the idle note's first sentence (which says "browser tab").
  const videoOn = videoOption && els.video.checked
  els.videoNote.hidden = !videoOn
  els.idleNote.hidden = videoOn
  if (r.kind === 'idle') els.videoNote.textContent = `Records the Orca window. Keep this tab visible.${/ Stops itself.*$/.exec(r.note)?.[0] ?? ''}`
  const videoOff = r.kind === 'recording' ? r.videoOff : null
  els.videoOff.hidden = !videoOff
  els.videoOff.textContent = videoOff ?? ''
  if (recording) {
    els.banner.classList.toggle('live', r.mode === 'live')
    els.banner.classList.toggle('still', r.mode === 'window')
    els.recTitle.textContent = r.title
    els.recLast.hidden = !r.detail
    els.recLast.textContent = r.detail ?? ''
    els.recNewest.hidden = !r.newest
    els.recNewest.textContent = r.newest ?? ''
    els.recNewest.title = r.newest ?? ''
    els.stopExport.textContent = r.mode === 'live' || r.mode === 'window' ? 'Stop & export' : 'Export GIF'
    els.discardQ.textContent = `Discard ${r.frames ? plural(r.frames, 'frame') : 'this recording'}?`
    if (r.mode === 'stopped' && (lastMode === 'live' || lastMode === 'window')) announce(`Recorder stopped. ${r.detail ?? ''}`)
  }
  lastMode = recording ? r.mode : null
  ticks = recording && r.ticks
  const caption = r.kind === 'idle' || r.kind === 'recording' ? r.captionWarning : null
  els.captionWarn.hidden = !caption
  els.captionWarn.textContent = caption ?? ''
  const recBusy = [...busy].some((k) => !k.includes(':'))
  for (const b of els.record.querySelectorAll<HTMLButtonElement>('button[data-control]')) {
    setBusy(b, b.dataset.control!, recBusy)
  }
  // Nothing to export before the first frame, in every mode. aria-disabled keeps it focusable.
  const noFrames = r.kind === 'recording' && !r.canExport
  if (noFrames) els.stopExport.setAttribute('aria-disabled', 'true')
  else els.stopExport.removeAttribute('aria-disabled')
  els.stopExport.title = noFrames ? 'Available after the first frame' : ''
  els.label.disabled = recBusy
  els.video.disabled = recBusy

  // Body
  const body = view.body
  if (loadError) drawError(loadError, true)
  else document.getElementById('load-error')?.remove()
  if (body.kind === 'no-workspace') drawNoWorkspace(body.title, body.text)
  else if (body.kind === 'empty') drawEmpty(state.workspace?.name ?? '', r.kind === 'idle')
  else drawGallery(body.count, view.header, now)
  dropStaleGifs()
}

function drawError(text: string, keep = false): void {
  // With a state already drawn, the error sits above it instead of replacing it.
  let box = document.getElementById('load-error')
  if (!box) {
    box = el('div', 'msg')
    box.id = 'load-error'
    box.setAttribute('role', 'alert')
  }
  const busyNow = busy.has('retry')
  const retry = button('Try again', 'btn secondary', 'retry')
  retry.disabled = busyNow
  if (busyNow) retry.setAttribute('aria-busy', 'true')
  const row = el('div', 'row')
  row.append(retry)
  box.replaceChildren(el('p', 'msg-title', keep ? 'Showing the last proofs loaded' : "Couldn't load proofs"), el('p', 'msg-text', text), row)
  if (keep) {
    box.style.marginBottom = '20px'
    if (box.parentElement !== els.body) els.body.prepend(box)
  } else els.body.replaceChildren(box)
}

function drawNoWorkspace(title: string, text: string): void {
  const box = section('no-workspace')
  box.replaceChildren(el('h2', 'msg-title', title), el('p', 'msg-text', text))
}

function section(kind: string): HTMLElement {
  let box = els.body.querySelector<HTMLElement>(`:scope > [data-kind="${kind}"]`)
  if (!box) {
    for (const child of [...els.body.children]) if (child.id !== 'load-error') child.remove()
    box = el('div', 'msg')
    box.dataset.kind = kind
    els.body.append(box)
  }
  return box
}

/** `canRecord`: the Record button is showing (no session, ffmpeg present). */
function drawEmpty(wsName: string, canRecord: boolean): void {
  const box = section('empty')
  const cmds = el('ul', 'cmds')
  const rows: [string, string][] = [
    ['orca-gif-proof start', 'Start recording; frames are kept as the screen changes'],
    ['orca-gif-proof finish', 'Stop and export the GIF; it appears here'],
    ['orca-gif-proof snap --label "Saved the form"', 'Optional: a labelled frame at a key moment']
  ]
  for (const [cmd, what] of rows) {
    const li = el('li')
    li.append(el('span', 'what', what), el('code', '', cmd))
    cmds.append(li)
  }
  const parts: Node[] = [
    el('h2', 'msg-title', 'No proofs yet'),
    el('p', 'msg-text', `An agent records a GIF proof of its work in ${wsName || 'this worktree'} with two commands:`),
    cmds
  ]
  if (canRecord) parts.push(el('p', 'msg-text', 'Or press Record above, then Stop & export.'))
  box.replaceChildren(...parts)
}

function drawGallery(count: string, header: Header | null, now: number): void {
  const box = section('gallery')
  box.classList.remove('msg')
  let head = box.querySelector<HTMLElement>('.section-h')
  let list = box.querySelector<HTMLElement>('.cards')
  if (!head || !list) {
    head = el('h2', 'section-h')
    list = el('ul', 'cards')
    list.setAttribute('aria-label', 'GIF proofs, newest first')
    box.replaceChildren(head, list)
  }
  const updated = el('span', 'updated', header?.updated ?? '')
  updated.title = header?.updatedTitle ?? ''
  head.replaceChildren(el('span', '', count), updated)

  const existing = new Map<string, HTMLElement>()
  for (const li of list.querySelectorAll<HTMLElement>(':scope > li')) existing.set(li.dataset.proofId!, li)
  const order: HTMLElement[] = []
  for (const proof of state!.proofs) {
    const card = cardOf(proof, now, locale, state!.workspace?.branch ?? null)
    let li = existing.get(card.id)
    existing.delete(card.id)
    if (!li) li = buildCard(card)
    updateCard(li, card)
    order.push(li)
  }
  for (const li of existing.values()) {
    observer.unobserve(li.querySelector('.media')!)
    li.remove()
  }
  // Reorder without detaching cards that are already in place (keeps GIFs playing).
  order.forEach((li, i) => {
    if (list!.children[i] !== li) list!.insertBefore(li, list!.children[i] ?? null)
  })
}

function buildCard(card: CardView): HTMLElement {
  const li = el('li', 'card')
  li.dataset.proofId = card.id
  const media = el('div', 'media')
  media.dataset.proofId = card.id
  media.append(msg(''))
  const title = el('h3', 'card-title')
  // When, then the numbers; the branch gets its own line so its end (the part that differs) shows.
  const meta1 = el('p', 'meta')
  const time = el('time')
  const sep = el('span', 'sep', '·')
  sep.setAttribute('aria-hidden', 'true')
  meta1.append(time, sep, el('span', 'nums'))
  const meta2 = el('p', 'meta branch-line')
  const videoTag = el('span', 'tag video-tag', 'video')
  videoTag.title = 'Recorded as true video: the card plays the MP4; Copy Markdown and Open use the GIF'
  const other = el('span', 'tag', 'other branch')
  other.title = "Recorded on a branch other than this workspace's current one"
  meta2.append(el('span', 'branch'), other, videoTag)
  const actions = el('div', 'row actions')
  const status = el('p', 'card-status')
  status.setAttribute('role', 'status')
  li.append(media, title, meta1, meta2, actions, status)
  observer.observe(media)
  return li
}

function updateCard(li: HTMLElement, card: CardView): void {
  const media = li.querySelector<HTMLElement>('.media')!
  media.style.aspectRatio = String(card.aspect)
  fillMedia(media)

  const title = li.querySelector('.card-title')!
  title.textContent = card.title
  title.setAttribute('title', card.title)
  const time = li.querySelector('time')!
  time.textContent = card.when
  time.title = card.whenTitle
  time.dateTime = new Date(state!.proofs.find((p) => p.id === card.id)!.createdAt).toISOString()
  const branch = li.querySelector<HTMLElement>('.branch')!
  branch.textContent = card.branch ?? 'no branch'
  branch.title = card.branch ?? ''
  li.querySelector<HTMLElement>('.branch-line .tag')!.hidden = !card.otherBranch
  li.querySelector('.nums')!.textContent = card.nums
  li.querySelector<HTMLElement>('.video-tag')!.hidden = !card.video

  const actions = li.querySelector<HTMLElement>('.actions')!
  const confirming = confirmingDelete.has(card.id)
  const want = confirming ? 'confirm' : 'normal'
  if (actions.dataset.mode !== want) {
    actions.dataset.mode = want
    if (confirming) {
      actions.setAttribute('role', 'group')
      actions.setAttribute('aria-label', `Delete ${card.title}?`)
      // Delete also removes the copy `finish --out` made, which may be a committed file: say so.
      const q = el('span', 'confirm-q', card.copy ? 'Delete proof and its copy?' : 'Delete this proof?')
      if (card.copy) q.title = `Also deletes ${card.copy}`
      actions.replaceChildren(
        q,
        el('span', 'spacer'),
        button('Delete', 'btn danger', 'delete-confirm', card.id),
        button('Keep', 'btn ghost', 'delete-cancel', card.id)
      )
    } else {
      actions.removeAttribute('role')
      actions.removeAttribute('aria-label')
      const copy = button('Copy Markdown', 'btn secondary', 'copy', card.id)
      copy.title = card.markdown
      actions.replaceChildren(
        copy,
        button('Open', 'btn ghost', 'open', card.id),
        el('span', 'spacer'),
        button('Delete', 'btn ghost del', 'delete', card.id)
      )
    }
  }
  const copy = actions.querySelector<HTMLElement>('[data-control="copy"]')
  if (copy) copy.title = card.markdown
  const del = actions.querySelector<HTMLElement>('[data-control="delete"]')
  del?.setAttribute('aria-label', `Delete ${card.title}`)
  const cardBusy = [...busy].some((k) => k.endsWith(`:${card.id}`))
  for (const b of actions.querySelectorAll<HTMLButtonElement>('button')) setBusy(b, `${b.dataset.control}:${card.id}`, cardBusy)

  const status = li.querySelector<HTMLElement>('.card-status')!
  const s = cardStatus.get(card.id)
  const key = s ? `${s.text}|${s.code ?? ''}` : ''
  if (status.dataset.key !== key) {
    status.dataset.key = key
    status.replaceChildren(s?.text ?? '')
    if (s?.code) {
      // The copy fallback: the Markdown, selectable; focusing it selects it all.
      const code = el('code', 'copy-text', s.code)
      code.tabIndex = 0
      code.addEventListener('focus', () => getSelection()?.selectAllChildren(code))
      status.append(code)
    }
  }
  status.classList.toggle('err', !!s?.err)
}

// ----- wiring --------------------------------------------------------------------------------------

orca.plugin.on('proofs.changed', () => void refresh())
// The worker may be idle (and its folder watcher stopped); these keep the panel current anyway.
orca.on('workspace.changed', () => void refresh())
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void refresh()
})
reducedMotion.addEventListener('change', () => {
  for (const m of document.querySelectorAll<HTMLElement>('.media')) fillMedia(m)
})
// Relative times ("3 min ago") stay true without asking the worker anything.
setInterval(() => {
  if (state) render()
}, 30_000)
// The live banner's clock (browser recordings only; never while the Orca window is recorded).
setInterval(() => {
  if (state && ticks) render()
}, 1000)

void refresh()
