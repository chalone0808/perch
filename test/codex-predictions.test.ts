import { test, expect } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CodexNativePredictionProvider,
  codexAppServerSocket,
  type AppServerTransport,
} from '../src/codex-predictions'

const BIN = existsSync('/usr/bin/true') ? '/usr/bin/true' : '/bin/true'
const PROBE_THREAD = '00000000-0000-4000-8000-000000000000'

/// Records the JSON-RPC calls and lets each test choose the prediction outcome. The probe uses a
/// fixed bogus thread id; real requests use the session id the test supplies.
class FakeTransport implements AppServerTransport {
  calls: { method: string; params: any }[] = []
  notifications = new Set<(method: string, params: any) => void>()
  unsupported = false
  autoComplete: { type: string; text?: string | null } | null = null
  closed = false

  request(method: string, params: unknown) {
    this.calls.push({ method, params })
    if (method === 'thread/prediction/request') {
      if (this.unsupported) {
        return Promise.resolve({ error: { code: -32601, message: 'thread/prediction/request is not implemented yet' } })
      }
      const real = (params as any)?.threadId !== PROBE_THREAD
      if (real && this.autoComplete) {
        const sourceTurnId = (params as any)?.sourceTurnId
        const result = this.autoComplete
        queueMicrotask(() => this.emit('thread/prediction/updated', {
          threadId: (params as any)?.threadId, sourceTurnId, result,
        }))
      }
    }
    return Promise.resolve({ result: {} })
  }

  notify() {}

  onNotification(handler: (method: string, params: any) => void) {
    this.notifications.add(handler)
    return () => this.notifications.delete(handler)
  }

  emit(method: string, params: any) {
    for (const handler of [...this.notifications]) handler(method, params)
  }

  close() { this.closed = true }

  predictionCalls() {
    return this.calls.filter((c) => c.method === 'thread/prediction/request')
  }
}

const makeProvider = (transport: FakeTransport, extra: { availabilityTtlMs?: number } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-pred-'))
  const socketPath = join(dir, 'app-server.sock')
  writeFileSync(socketPath, '')
  const provider = new CodexNativePredictionProvider({
    bin: BIN,
    socketPath,
    homeDir: dir,
    env: {},
    transportFactory: () => transport,
    availabilityTtlMs: extra.availabilityTtlMs ?? 60_000,
    probeTimeoutMs: 1_000,
  })
  return { provider, dir }
}

const tick = () => Bun.sleep(5)

/// A disposable app-server: a Bun WebSocket server listening on a Unix socket, the same transport
/// the real Codex app-server exposes. `handler` answers JSON-RPC requests.
const unixServer = (
  handler: (msg: any, send: (body: any) => void) => void,
  open?: (ws: any) => void,
) => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-pred-ws-'))
  const socketPath = join(dir, 'app-server.sock')
  const requests: any[] = []
  const server = Bun.serve({
    unix: socketPath,
    fetch(req, srv) {
      if (srv.upgrade(req)) return
      return new Response('upgrade required', { status: 400 })
    },
    websocket: {
      open(ws) { open?.(ws) },
      message(ws, raw) {
        const msg = JSON.parse(String(raw))
        requests.push(msg)
        handler(msg, (body) => ws.send(JSON.stringify(body)))
      },
    },
  })
  return { server, socketPath, dir, requests }
}

const closeUnixServer = (mock: { server: { stop: (force?: boolean) => void }; dir: string }) => {
  try { mock.server.stop(true) } catch {}
  rmSync(mock.dir, { recursive: true, force: true })
}

test('availability is unavailable when the runtime answers -32601, and is cached', async () => {
  const transport = new FakeTransport()
  transport.unsupported = true
  const { provider, dir } = makeProvider(transport)
  try {
    const first = await provider.availability()
    expect(first.available).toBe(false)
    expect(first.reason).toContain('does not implement')
    expect(first.generatesText).toBe(true)
    const probes = transport.predictionCalls().length
    expect(probes).toBe(1)
    const second = await provider.availability()
    expect(second.available).toBe(false)
    // Cached for the backend version/TTL: a repeated check does not re-probe.
    expect(transport.predictionCalls().length).toBe(probes)
    // A disconnected transport clears the cache, so the next check probes again.
    provider.close()
    await provider.availability()
    expect(transport.predictionCalls().length).toBe(probes + 1)
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('availability is available when the runtime answers the probe', async () => {
  const transport = new FakeTransport()
  const { provider, dir } = makeProvider(transport)
  try {
    const availability = await provider.availability()
    expect(availability.available).toBe(true)
    expect(availability.backendVersion).toBeDefined()
    const initialize = transport.calls.find((c) => c.method === 'initialize')
    expect((initialize?.params as any).capabilities.experimentalApi).toBe(true)
    expect(transport.predictionCalls()).toHaveLength(1)
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('completed text and null both resolve, and duplicate updates are ignored', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = { type: 'completed', text: '  Run the focused tests.  ' }
  const { provider, dir } = makeProvider(transport)
  try {
    const result = await provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    expect(result.status).toBe('completed')
    expect(result.text).toBe('Run the focused tests.')
    // A late duplicate notification must not resolve anything twice or throw.
    transport.emit('thread/prediction/updated', {
      threadId: 'thread-1', sourceTurnId: 'turn-1', result: { type: 'completed', text: 'other' },
    })
    expect(transport.predictionCalls().filter((c) => (c.params as any).threadId === 'thread-1')).toHaveLength(1)

    transport.autoComplete = { type: 'completed', text: null }
    const nullResult = await provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-2', deadline: Date.now() + 500 })
    expect(nullResult).toEqual({ status: 'completed', text: null })
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failed update resolves as failed without text', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = { type: 'failed' }
  const { provider, dir } = makeProvider(transport)
  try {
    const result = await provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    expect(result.status).toBe('failed')
    expect(result.text).toBeUndefined()
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a request that reaches its deadline expires', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const result = await provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 40 })
    expect(result.status).toBe('expired')
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('abort cancels and a late result cannot revive the request', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const controller = new AbortController()
    const pending = provider.request({
      sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500, signal: controller.signal,
    })
    await tick()
    controller.abort()
    expect((await pending).status).toBe('cancelled')
    const count = transport.predictionCalls().filter((c) => (c.params as any).threadId === 'thread-1').length
    // A notification that arrives after cancellation is muted, not delivered to a new promise.
    transport.emit('thread/prediction/updated', {
      threadId: 'thread-1', sourceTurnId: 'turn-1', result: { type: 'completed', text: 'late' },
    })
    expect(transport.predictionCalls().filter((c) => (c.params as any).threadId === 'thread-1')).toHaveLength(count)
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a deliberate new request for the same turn is not suppressed by an old cancel', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const controller = new AbortController()
    const first = provider.request({
      sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500, signal: controller.signal,
    })
    await tick()
    controller.abort()
    expect((await first).status).toBe('cancelled')
    await tick()
    transport.autoComplete = { type: 'completed', text: 'second try' }
    const again = await provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    expect(again).toMatchObject({ status: 'completed', text: 'second try' })
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('requests for the same thread and turn coalesce', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const a = provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    const b = provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    expect(b).toBe(a)
    await tick()
    expect(transport.predictionCalls().filter((c) => (c.params as any).threadId === 'thread-1')).toHaveLength(1)
    transport.emit('thread/prediction/updated', {
      threadId: 'thread-1', sourceTurnId: 'turn-1', result: { type: 'completed', text: 'once' },
    })
    expect(await a).toMatchObject({ status: 'completed', text: 'once' })
    expect(await b).toMatchObject({ status: 'completed', text: 'once' })
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an update for a different turn does not resolve the request', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const pending = provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    await tick()
    transport.emit('thread/prediction/updated', {
      threadId: 'thread-1', sourceTurnId: 'turn-old', result: { type: 'completed', text: 'stale' },
    })
    const raced = await Promise.race([
      pending.then((r) => r.status),
      Bun.sleep(25).then(() => 'still-pending'),
    ])
    expect(raced).toBe('still-pending')
    transport.emit('thread/prediction/updated', {
      threadId: 'thread-1', sourceTurnId: 'turn-1', result: { type: 'completed', text: 'fresh' },
    })
    expect(await pending).toMatchObject({ status: 'completed', text: 'fresh' })
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a transport disconnect fails an in-flight request as unavailable', async () => {
  const transport = new FakeTransport()
  transport.autoComplete = null
  const { provider, dir } = makeProvider(transport)
  try {
    const pending = provider.request({ sessionId: 'thread-1', sourceTurnId: 'turn-1', deadline: Date.now() + 500 })
    await tick()
    transport.emit('transport/closed', { reason: 'Codex app-server proxy exited.' })
    const result = await pending
    expect(result.status).toBe('unavailable')
    expect(result.reason).toContain('exited')
  } finally {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the Unix WebSocket transport initializes once and caches -32601 per backend version', async () => {
  let initializes = 0
  const mock = unixServer((msg, send) => {
    if (msg.method === 'initialize') {
      initializes++
      // A second handshake on the same connection is an error, exactly like the real server.
      send(initializes === 1
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Already initialized' } })
    } else if (msg.method === 'thread/prediction/request') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not implemented' } })
    }
  })
  const provider = new CodexNativePredictionProvider({
    bin: BIN, socketPath: mock.socketPath, homeDir: mock.dir, env: {},
    availabilityTtlMs: 10, probeTimeoutMs: 500,
  })
  try {
    const first = await provider.availability()
    expect(first.available).toBe(false)
    expect(first.reason).toContain('does not implement')
    expect(initializes).toBe(1)
    const probes = mock.requests.filter((r) => r.method === 'thread/prediction/request').length
    expect(probes).toBe(1)

    // Even after the cache TTL, -32601 is remembered for this backend version: no new handshake
    // and no repeated probe, so an unsupported build cannot hang or re-run work.
    await Bun.sleep(15)
    const second = await provider.availability()
    expect(second.available).toBe(false)
    expect(second.reason).toContain('does not implement')
    expect(initializes).toBe(1)
    expect(mock.requests.filter((r) => r.method === 'thread/prediction/request').length).toBe(probes)
  } finally {
    provider.close()
    closeUnixServer(mock)
  }
})

test('concurrent capability checks share a single initialization', async () => {
  let initializes = 0
  const mock = unixServer((msg, send) => {
    if (msg.method === 'initialize') {
      initializes++
      send(initializes === 1
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Already initialized' } })
    } else if (msg.method === 'thread/prediction/request') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown thread' } })
    }
  })
  const provider = new CodexNativePredictionProvider({
    bin: BIN, socketPath: mock.socketPath, homeDir: mock.dir, env: {}, probeTimeoutMs: 500,
  })
  try {
    const [a, b] = await Promise.all([provider.availability(), provider.availability()])
    expect(a.available).toBe(true)
    expect(b.available).toBe(true)
    expect(initializes).toBe(1)
  } finally {
    provider.close()
    closeUnixServer(mock)
  }
})

test('a capability refresh probes again without repeating initialization', async () => {
  let initializes = 0
  const mock = unixServer((msg, send) => {
    if (msg.method === 'initialize') {
      initializes++
      send(initializes === 1
        ? { jsonrpc: '2.0', id: msg.id, result: {} }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Already initialized' } })
    } else if (msg.method === 'thread/prediction/request') {
      // A supported server rejects the bogus probe thread rather than -32601.
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown thread' } })
    }
  })
  const provider = new CodexNativePredictionProvider({
    bin: BIN, socketPath: mock.socketPath, homeDir: mock.dir, env: {},
    availabilityTtlMs: 5, probeTimeoutMs: 500,
  })
  try {
    expect((await provider.availability()).available).toBe(true)
    await Bun.sleep(15)
    const refreshed = await provider.availability()
    expect(refreshed.available).toBe(true)
    expect(initializes).toBe(1)
    expect(mock.requests.filter((r) => r.method === 'thread/prediction/request')).toHaveLength(2)
  } finally {
    provider.close()
    closeUnixServer(mock)
  }
})

test('a handshake timeout is unavailable instead of hanging', async () => {
  const mock = unixServer(() => {}) // accepts the upgrade, never answers
  const provider = new CodexNativePredictionProvider({
    bin: BIN, socketPath: mock.socketPath, homeDir: mock.dir, env: {},
    probeTimeoutMs: 100,
  })
  try {
    const started = Date.now()
    const availability = await provider.availability()
    expect(availability.available).toBe(false)
    expect(availability.reason).toBeTruthy()
    expect(Date.now() - started).toBeLessThan(2_000)
  } finally {
    provider.close()
    closeUnixServer(mock)
  }
})

test('a socket closed during the handshake is unavailable', async () => {
  const mock = unixServer(() => {}, (ws) => ws.close())
  const provider = new CodexNativePredictionProvider({
    bin: BIN, socketPath: mock.socketPath, homeDir: mock.dir, env: {},
    probeTimeoutMs: 500,
  })
  try {
    const availability = await provider.availability()
    expect(availability.available).toBe(false)
    expect(availability.reason).toBeTruthy()
  } finally {
    provider.close()
    closeUnixServer(mock)
  }
})

test('the socket path can be overridden for an isolated test home', () => {
  expect(codexAppServerSocket('/tmp/home', {})).toBe('/tmp/home/.codex/app-server-control/app-server-control.sock')
  expect(codexAppServerSocket('/tmp/home', { PERCH_CODEX_APP_SERVER_SOCK: '/tmp/custom.sock' })).toBe('/tmp/custom.sock')
})
