// Internal to smooth recording: a minimal Chrome DevTools Protocol client over Node's built-in
// WebSocket (Node 22+), and the helpers that find, launch and reach a headless Chrome. No
// packages: the plugin runs from source with type stripping.

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void }
type Listener = (params: Record<string, unknown>) => void

/** One WebSocket to one DevTools target (a page). */
export class CdpSession {
  #ws: WebSocket
  #next = 1
  #pending = new Map<number, Pending>()
  #listeners = new Map<string, Set<Listener>>()
  closed: Promise<void>

  private constructor(ws: WebSocket) {
    this.#ws = ws
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', () => {
        for (const p of this.#pending.values()) p.reject(new Error('DevTools connection closed'))
        this.#pending.clear()
        resolve()
      })
    })
    ws.addEventListener('message', (ev) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } }
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (msg.id !== undefined) {
        const p = this.#pending.get(msg.id)
        if (!p) return
        this.#pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message ?? 'DevTools error'))
        else p.resolve(msg.result)
      } else if (msg.method) {
        for (const fn of this.#listeners.get(msg.method) ?? []) fn(msg.params ?? {})
      }
    })
  }

  static connect(url: string, timeoutMs = 10_000): Promise<CdpSession> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`DevTools did not answer at ${url}`))
      }, timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(new CdpSession(ws))
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error(`Cannot connect to DevTools at ${url}`))
      }, { once: true })
    })
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.#next++
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.#ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method: string, fn: Listener): () => void {
    let set = this.#listeners.get(method)
    if (!set) this.#listeners.set(method, (set = new Set()))
    set.add(fn)
    return () => set!.delete(fn)
  }

  /** The next event of `method`, or null after `timeoutMs`. */
  once(method: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
    return new Promise((resolve) => {
      const off = this.on(method, (p) => {
        clearTimeout(timer)
        off()
        resolve(p)
      })
      const timer = setTimeout(() => {
        off()
        resolve(null)
      }, timeoutMs)
    })
  }

  /** Runs `expression` in the page and returns its value (promises awaited). */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const r = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text ?? 'page script failed')
    return r.result?.value as T
  }

  close(): void {
    try {
      this.#ws.close()
    } catch {}
  }
}

/** The first page target's WebSocket URL on a local DevTools port. */
export async function pageTarget(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = (await res.json()) as { type: string; webSocketDebuggerUrl?: string }[]
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page?.webSocketDebuggerUrl) throw new Error('The recording browser has no page open')
  return page.webSocketDebuggerUrl
}

export async function connectPage(port: number): Promise<CdpSession> {
  return CdpSession.connect(await pageTarget(port))
}

/** Places a Chrome or Chromium binary usually lives, newest choices first. */
export function chromeCandidates(env: Record<string, string | undefined> = process.env, platform = process.platform, home = os.homedir()): string[] {
  const out: string[] = []
  if (env.ORCA_GIF_PROOF_CHROME) out.push(env.ORCA_GIF_PROOF_CHROME)
  if (platform === 'darwin') {
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium')
  } else if (platform === 'win32') {
    for (const base of [env['PROGRAMFILES'], env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]) {
      if (base) out.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  } else {
    for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
      for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) out.push(path.join(dir, name))
    }
  }
  // Playwright's downloaded Chromium, when an agent installed it.
  const cache = env.PLAYWRIGHT_BROWSERS_PATH || (platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright') : path.join(home, '.cache', 'ms-playwright'))
  try {
    for (const d of readdirSync(cache).filter((n) => /^chromium-\d+$/.test(n)).sort().reverse()) {
      out.push(path.join(cache, d, 'chrome-linux64', 'chrome'), path.join(cache, d, 'chrome-linux', 'chrome'))
    }
  } catch {}
  return out
}

export function findChrome(env?: Record<string, string | undefined>): string | null {
  return chromeCandidates(env).find((p) => existsSync(p)) ?? null
}

export type LaunchedChrome = { child: ChildProcess; port: number }

/** Starts headless Chrome with a DevTools port, its profile in `profileDir`. */
export async function launchChrome(bin: string, profileDir: string, viewport: { width: number; height: number }, timeoutMs = 20_000): Promise<LaunchedChrome> {
  const child = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      `--window-size=${viewport.width},${viewport.height}`,
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--force-color-profile=srgb',
      'about:blank',
    ],
    { stdio: 'ignore' }
  )
  const portFile = path.join(profileDir, 'DevToolsActivePort')
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`Chrome exited at once (code ${child.exitCode})`)
    const text = await readFile(portFile, 'utf8').catch(() => '')
    const port = Number(text.split('\n')[0])
    if (port > 0) return { child, port }
    await new Promise((r) => setTimeout(r, 100))
  }
  child.kill('SIGKILL')
  throw new Error('Chrome did not open its DevTools port in time')
}
