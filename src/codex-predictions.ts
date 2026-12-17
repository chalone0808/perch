// Native Codex composer predictions. This talks to the Codex app-server that owns the Desktop
// conversation, not to a fresh CLI daemon: the prediction request needs the original thread and
// source turn loaded in the same server. A daemon that only reads a stored thread cannot answer
// for the live conversation, and resuming the chat from Perch would take ownership of it.
//
// The installed app-server protocol exposes `thread/prediction/request` in generated bindings,
// but its runtime may answer `-32601 not implemented` (verified on 0.171.0-alpha.13.2 and
// 0.178.0). A method in generated types is not proof of support, so availability is probed at
// runtime and cached per backend version.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'

export type PredictionStatus = 'completed' | 'failed' | 'unavailable' | 'cancelled' | 'expired'

export type PredictionProviderId = 'native' | 'independent'

/** One recent visible turn message. Independent predictions send only these to their endpoint. */
export interface PredictionMessage {
  role: 'user' | 'assistant'
  text: string
}

export interface PredictionResult {
  status: PredictionStatus
  /** Present for a completed prediction. Null/empty means the server produced no usable text. */
  text?: string | null
  reason?: string
}

export interface PredictionAvailability {
  available: boolean
  reason?: string
  /** This provider asks the model for new text and consumes usage when it runs. */
  generatesText: boolean
  backendVersion?: string
}

export interface PredictionRequestOptions {
  sessionId: string
  sourceTurnId: string
  /** Epoch milliseconds. The watcher sets this from the phone's request. */
  deadline: number
  signal?: AbortSignal
  /** Recent visible user/final-assistant messages. Independent uses this; native ignores it. */
  context?: PredictionMessage[]
}

/** A provider for one prediction strategy. */
export interface PredictionProvider {
  readonly id: PredictionProviderId
  availability(): Promise<PredictionAvailability>
  request(opts: PredictionRequestOptions): Promise<PredictionResult>
  /** Releases connections and fails in-flight work. */
  close?(): void
}

export interface AppServerTransport {
  request(method: string, params: unknown, timeoutMs?: number): Promise<{ result?: any; error?: { code: number; message: string } }>
  notify(method: string, params: unknown): void
  onNotification(handler: (method: string, params: any) => void): () => void
  close(): void
}

export type TransportFactory = (opts: {
  bin: string
  socketPath: string
  env: Record<string, string | undefined>
}) => AppServerTransport

const DEFAULT_SOCKET = join('.codex', 'app-server-control', 'app-server-control.sock')

export function codexAppServerSocket(homeDir: string, env: Record<string, string | undefined> = process.env): string {
  const configured = env.PERCH_CODEX_APP_SERVER_SOCK?.trim()
  return configured || join(homeDir || env.HOME || homedir(), DEFAULT_SOCKET)
}

/// A JSON-RPC client over `codex app-server proxy`, which forwards stdio to the running
/// app-server control socket. The proxy is the supported transport; Perch never speaks to the
/// private socket directly and never writes to the thread.
export function createProxyTransport(opts: {
  bin: string
  socketPath: string
  env: Record<string, string | undefined>
}): AppServerTransport {
  const child: ChildProcess = spawn(opts.bin, ['app-server', 'proxy', '--sock', opts.socketPath], {
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let nextId = 1
  let buf = ''
  const pending = new Map<number, { resolve: (v: any) => void; timer: ReturnType<typeof setTimeout> }>()
  const handlers = new Set<(method: string, params: any) => void>()
  let closed = false

  const failAll = (reason: string) => {
    if (closed) return
    closed = true
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.resolve({ error: { code: -32000, message: reason } })
    }
    pending.clear()
    for (const h of [...handlers]) h('transport/closed', { reason })
  }

  child.stdout?.on('data', (d) => {
    buf += d.toString()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let msg: any
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null) {
        const p = pending.get(msg.id)
        if (!p) continue
        pending.delete(msg.id)
        clearTimeout(p.timer)
        p.resolve(msg)
      } else if (typeof msg.method === 'string') {
        for (const h of [...handlers]) h(msg.method, msg.params)
      }
    }
  })
  child.stderr?.on('data', () => { /* boot noise; failures surface as a disconnect or timeout */ })
  child.once('exit', () => failAll('Codex app-server proxy exited.'))
  child.once('error', (e) => failAll(e.message))

  return {
    request(method, params, timeoutMs = 8_000) {
      if (closed) return Promise.resolve({ error: { code: -32000, message: 'Codex app-server proxy closed.' } })
      const id = nextId++
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          resolve({ error: { code: -32001, message: 'Codex app-server did not answer.' } })
        }, timeoutMs)
        pending.set(id, { resolve, timer })
        try {
          child.stdin?.write(JSON.stringify({ method, id, params }) + '\n')
        } catch (e) {
          pending.delete(id)
          clearTimeout(timer)
          resolve({ error: { code: -32000, message: e instanceof Error ? e.message : String(e) } })
        }
      })
    },
    notify(method, params) {
      if (closed) return
      try { child.stdin?.write(JSON.stringify({ method, params }) + '\n') } catch {}
    },
    onNotification(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    close() {
      failAll('Codex app-server proxy closed.')
      try { child.kill() } catch {}
    },
  }
}

/// A disposable/real app-server over stdio. Tests use it to exercise the protocol without a
/// Desktop daemon; production uses the proxy above.
export function createStdioTransport(opts: {
  bin: string
  env: Record<string, string | undefined>
}): AppServerTransport {
  const child: ChildProcess = spawn(opts.bin, ['app-server', '--listen', 'stdio://'], {
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let nextId = 1
  let buf = ''
  const pending = new Map<number, { resolve: (v: any) => void; timer: ReturnType<typeof setTimeout> }>()
  const handlers = new Set<(method: string, params: any) => void>()
  let closed = false
  const failAll = (reason: string) => {
    if (closed) return
    closed = true
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.resolve({ error: { code: -32000, message: reason } })
    }
    pending.clear()
    for (const h of [...handlers]) h('transport/closed', { reason })
  }
  child.stdout?.on('data', (d) => {
    buf += d.toString()
    let i: number
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let msg: any
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id != null) {
        const p = pending.get(msg.id)
        if (!p) continue
        pending.delete(msg.id)
        clearTimeout(p.timer)
        p.resolve(msg)
      } else if (typeof msg.method === 'string') {
        for (const h of [...handlers]) h(msg.method, msg.params)
      }
    }
  })
  child.stderr?.on('data', () => {})
  child.once('exit', () => failAll('Codex app-server exited.'))
  child.once('error', (e) => failAll(e.message))
  return {
    request(method, params, timeoutMs = 8_000) {
      if (closed) return Promise.resolve({ error: { code: -32000, message: 'Codex app-server closed.' } })
      const id = nextId++
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          resolve({ error: { code: -32001, message: 'Codex app-server did not answer.' } })
        }, timeoutMs)
        pending.set(id, { resolve, timer })
        try { child.stdin?.write(JSON.stringify({ method, id, params }) + '\n') } catch (e) {
          pending.delete(id)
          clearTimeout(timer)
          resolve({ error: { code: -32000, message: e instanceof Error ? e.message : String(e) } })
        }
      })
    },
    notify(method, params) {
      if (closed) return
      try { child.stdin?.write(JSON.stringify({ method, params }) + '\n') } catch {}
    },
    onNotification(handler) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    close() {
      failAll('Codex app-server closed.')
      try { child.kill() } catch {}
    },
  }
}

interface Waiter {
  resolve: (r: PredictionResult) => void
  timer: ReturnType<typeof setTimeout>
}

export class CodexNativePredictionProvider implements PredictionProvider {
  readonly id = 'native' as const
  private readonly env: Record<string, string | undefined>
  private readonly homeDir: string
  private readonly bin?: string
  private readonly socketPath: string
  private readonly factory: TransportFactory
  private transport: AppServerTransport | null = null
  private unsubscribe: (() => void) | null = null
  private availabilityCache: { at: number; version: string; value: PredictionAvailability } | null = null
  private versionCache: { at: number; value: string } | null = null
  private waiters = new Map<string, Waiter>()
  private inflight = new Map<string, Promise<PredictionResult>>()
  private muted = new Map<string, number>()
  private readonly now: () => number
  private readonly availabilityTtlMs: number
  private readonly probeTimeoutMs: number

  constructor(opts: {
    homeDir?: string
    env?: Record<string, string | undefined>
    bin?: string
    socketPath?: string
    transportFactory?: TransportFactory
    now?: () => number
    availabilityTtlMs?: number
    probeTimeoutMs?: number
  } = {}) {
    this.env = opts.env ?? process.env
    this.homeDir = opts.homeDir ?? this.env.HOME ?? homedir()
    this.bin = opts.bin
    this.socketPath = opts.socketPath ?? codexAppServerSocket(this.homeDir, this.env)
    this.factory = opts.transportFactory ?? ((o) => createProxyTransport(o))
    this.now = opts.now ?? (() => Date.now())
    this.availabilityTtlMs = opts.availabilityTtlMs ?? 60_000
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 2_500
  }

  private async backendVersion(): Promise<string> {
    if (this.versionCache && this.now() - this.versionCache.at < 10 * 60_000) return this.versionCache.value
    const bin = this.bin ?? this.resolveBin()
    let value = 'unknown'
    if (bin) {
      try {
        const p = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
        const out = await new Response(p.stdout).text()
        await p.exited
        value = out.trim().split('\n')[0] || 'unknown'
      } catch {}
    }
    this.versionCache = { at: this.now(), value }
    return value
  }

  private resolveBin(): string | undefined {
    if (this.bin) return this.bin
    const candidates = [
      this.env.PERCH_CODEX_BIN?.trim(),
      ...(this.env.PATH ?? '').split(':').filter(Boolean).map((dir) => join(dir, 'codex')),
      join(this.homeDir, '.local', 'bin', 'codex'),
      join(this.homeDir, '.bun', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    ].filter((x): x is string => !!x)
    return candidates.find((p) => existsSync(p))
  }

  private connect(): AppServerTransport | null {
    if (this.transport) return this.transport
    const bin = this.resolveBin()
    if (!bin || !existsSync(this.socketPath)) return null
    try {
      this.transport = this.factory({ bin, socketPath: this.socketPath, env: this.env })
      this.unsubscribe = this.transport.onNotification((method, params) => this.onNotification(method, params))
      return this.transport
    } catch {
      this.transport = null
      return null
    }
  }

  private disconnect(reason: string) {
    this.unsubscribe?.()
    this.unsubscribe = null
    try { this.transport?.close() } catch {}
    this.transport = null
    for (const [, w] of this.waiters) {
      clearTimeout(w.timer)
      w.resolve({ status: 'unavailable', reason })
    }
    this.waiters.clear()
    this.availabilityCache = null
  }

  async availability(): Promise<PredictionAvailability> {
    const version = await this.backendVersion()
    if (this.availabilityCache && this.availabilityCache.version === version &&
        this.now() - this.availabilityCache.at < this.availabilityTtlMs) {
      return this.availabilityCache.value
    }
    const unavailable = (reason: string): PredictionAvailability => ({
      available: false, reason, generatesText: true, backendVersion: version,
    })
    if (!this.resolveBin()) {
      return this.remember(version, unavailable('Codex CLI was not found; native predictions need the Codex Desktop app-server.'))
    }
    if (!existsSync(this.socketPath)) {
      return this.remember(version, unavailable(
        'Codex Desktop is not exposing its app-server control socket; native predictions are unavailable in this installation.',
      ))
    }
    const transport = this.connect()
    if (!transport) return this.remember(version, unavailable('Could not connect to the Codex app-server.'))
    const init = await transport.request('initialize', {
      clientInfo: { name: 'perch', title: 'Perch', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, this.probeTimeoutMs)
    if (init.error) return this.remember(version, unavailable(`Codex app-server handshake failed: ${init.error.message}`))
    transport.notify('initialized', {})
    // Runtime support is proven by asking the server, not by generated bindings. A bogus thread
    // must not create work; a supported server answers with a thread/validation error, while an
    // unsupported one returns -32601.
    const probe = await transport.request('thread/prediction/request', {
      threadId: '00000000-0000-4000-8000-000000000000',
      sourceTurnId: '00000000-0000-4000-8000-000000000001',
    }, this.probeTimeoutMs)
    if (probe.error?.code === -32601) {
      return this.remember(version, unavailable(
        `This Codex build (${version}) does not implement native composer predictions (thread/prediction/request).`,
      ))
    }
    if (probe.error?.code === -32001 || probe.error?.code === -32000) {
      return this.remember(version, unavailable(probe.error.message))
    }
    return this.remember(version, {
      available: true,
      reason: 'Native predictions require this chat to remain loaded in Codex Desktop.',
      generatesText: true,
      backendVersion: version,
    })
  }

  private remember(version: string, value: PredictionAvailability): PredictionAvailability {
    if (!value.available) {
      // A failed probe leaves no useful connection behind. Disconnect first: it clears the
      // availability cache, which must then hold this negative result.
      this.disconnect(value.reason ?? 'Native predictions are unavailable.')
    }
    this.availabilityCache = { at: this.now(), version, value }
    return value
  }

  private onNotification(method: string, params: any) {
    if (method === 'transport/closed') {
      this.disconnect(typeof params?.reason === 'string' ? params.reason : 'Codex app-server disconnected.')
      return
    }
    if (method !== 'thread/prediction/updated') return
    const threadId = typeof params?.threadId === 'string' ? params.threadId : ''
    const sourceTurnId = typeof params?.sourceTurnId === 'string' ? params.sourceTurnId : ''
    if (!threadId || !sourceTurnId) return
    const key = `${threadId}\0${sourceTurnId}`
    const mutedUntil = this.muted.get(key) ?? 0
    if (this.now() < mutedUntil) return // a late result from a cancelled/expired request
    const waiter = this.waiters.get(key)
    if (!waiter) return // stale notification for another turn/request
    this.waiters.delete(key)
    clearTimeout(waiter.timer)
    const result = params?.result
    if (result?.type === 'completed') {
      const text = typeof result.text === 'string' && result.text.trim() ? result.text.trim() : null
      waiter.resolve({ status: 'completed', text })
    } else {
      waiter.resolve({ status: 'failed', reason: 'Codex could not generate a suggestion.' })
    }
  }

  private mute(key: string, ms = 30_000) {
    this.muted.set(key, this.now() + ms)
    for (const [k, until] of this.muted) if (until < this.now()) this.muted.delete(k)
  }

  request(opts: PredictionRequestOptions): Promise<PredictionResult> {
    const key = `${opts.sessionId}\0${opts.sourceTurnId}`
    const existing = this.inflight.get(key)
    if (existing) return existing
    const p = this.runRequest(key, opts).finally(() => {
      if (this.inflight.get(key) === p) this.inflight.delete(key)
    })
    this.inflight.set(key, p)
    return p
  }

  private async runRequest(key: string, opts: PredictionRequestOptions): Promise<PredictionResult> {
    const availability = await this.availability()
    if (!availability.available) return { status: 'unavailable', reason: availability.reason }
    const transport = this.connect()
    if (!transport) return { status: 'unavailable', reason: 'Codex app-server is not connected.' }
    const remaining = Math.max(0, opts.deadline - this.now())
    if (!remaining) return { status: 'expired' }
    return await new Promise<PredictionResult>((resolve) => {
      let settled = false
      const finish = (r: PredictionResult) => {
        if (settled) return
        settled = true
        const w = this.waiters.get(key)
        if (w) {
          this.waiters.delete(key)
          clearTimeout(w.timer)
        }
        opts.signal?.removeEventListener('abort', onAbort)
        resolve(r)
      }
      const onAbort = () => {
        this.mute(key)
        finish({ status: 'cancelled' })
      }
      if (opts.signal?.aborted) return onAbort()
      opts.signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => {
        this.mute(key)
        finish({ status: 'expired' })
      }, remaining)
      // A deliberate new request for the same turn supersedes an earlier cancel/expiry mute.
      this.muted.delete(key)
      this.waiters.set(key, { resolve: finish, timer })
      void transport.request('thread/prediction/request', {
        threadId: opts.sessionId,
        sourceTurnId: opts.sourceTurnId,
      }, remaining).then((res) => {
        if (res.error) {
          this.mute(key)
          if (res.error.code === -32601) {
            this.availabilityCache = null
            finish({ status: 'unavailable', reason: 'This Codex build does not implement native composer predictions.' })
          } else {
            finish({ status: 'failed', reason: res.error.message })
          }
        }
        // A successful RPC has an empty result; the notification carries the text.
      }).catch((e) => {
        this.mute(key)
        finish({ status: 'unavailable', reason: e instanceof Error ? e.message : String(e) })
      })
    })
  }

  /** Drops the connection and fails in-flight requests. Used at watcher shutdown and tests. */
  close() {
    this.disconnect('Codex predictions stopped.')
  }

  /** Test hook: current socket path (without exposing any secret). */
  get socket() { return this.socketPath }
}
