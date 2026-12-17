import { afterAll, test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Watcher, type Msg } from '../src/watcher'
import {
  CodexNativePredictionProvider,
  type PredictionRequestOptions,
  type PredictionResult,
} from '../src/codex-predictions'

const HOME = mkdtempSync(join(tmpdir(), 'perch-pred-home-'))
afterAll(() => rmSync(HOME, { recursive: true, force: true }))
const KEY_A = 'A'.repeat(43)
const KEY_B = 'B'.repeat(43)

const msg = (type: string, body: any, session_id: string, id = crypto.randomUUID()): Msg =>
  ({ id, type, session_id, body, ts: '' })
const out = (w: Watcher) =>
  (w.db.query('select json from outbox order by seq').all() as { json: string }[]).map((r) => JSON.parse(r.json))
const replies = (w: Watcher, requestId: string) =>
  out(w).filter((m) => m.type === 'composer_prediction' && m.body?.request_id === requestId)
const settle = () => Bun.sleep(15)

class FakeProvider {
  readonly id: 'native' | 'independent'
  available = true
  reason = 'unsupported here'
  calls: PredictionRequestOptions[] = []
  signals: AbortSignal[] = []
  resolvers: ((r: PredictionResult) => void)[] = []

  constructor(id: 'native' | 'independent' = 'native') {
    this.id = id
  }

  async availability() {
    return {
      available: this.available,
      reason: this.available ? undefined : this.reason,
      generatesText: true,
    }
  }

  request(opts: PredictionRequestOptions) {
    this.calls.push(opts)
    if (opts.signal) this.signals.push(opts.signal)
    return new Promise<PredictionResult>((resolve) => this.resolvers.push(resolve))
  }
}

const watcher = () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.machine = 'test-machine'
  w.set('phones', JSON.stringify([{ name: 'phone-a', pubkey: KEY_A }]))
  const provider = new FakeProvider('native')
  const independent = new FakeProvider('independent')
  w.predictionProvider = provider as any
  w.independentPredictionProvider = independent as any
  return { w, provider, independent }
}

const desktopSession = (w: Watcher, id: string, cwd: string, turn: string) => {
  w.sessionStart({ session_id: id, cwd, keys: null, agent: 'codex', agent_desktop: true })
  w.announce(id)
  w.stop({ session_id: id, cwd, turn_id: turn })
}

const ask = (w: Watcher, session: string, requestId: string, sourceTurn: string, from = KEY_A, extra: any = {}) =>
  w.receive(msg('prediction_request', {
    request_id: requestId,
    source_turn_id: sourceTurn,
    provider: 'native',
    opt_in: true,
    expires_at: Date.now() + 8_000,
    ...extra,
  }, session), from)

test('a genuine completed Codex Desktop turn yields one phone-bound suggestion', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()

    // The session_start capability advertises runtime support and the exact completed turn.
    const starts = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1')
    expect(starts.at(-1)?.body.composer_predictions).toMatchObject({
      supported: true, available: true, provider: 'native', generates_text: true,
    })
    expect(starts.at(-1)?.body.last_turn_id).toBe('turn-1')

    ask(w, 's1', 'req-1', 'turn-1')
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0]).toMatchObject({ sessionId: 's1', sourceTurnId: 'turn-1' })

    provider.resolvers[0]({ status: 'completed', text: 'Run the focused tests.' })
    await settle()

    const [reply] = replies(w, 'req-1')
    expect(reply.body).toMatchObject({
      request_id: 'req-1',
      ref: 'req-1',
      source_turn_id: 'turn-1',
      provider: 'native',
      status: 'completed',
      text: 'Run the focused tests.',
    })
    expect(reply.to).toEqual([KEY_A])
    // One answer per request, and no transcript/reply message was produced.
    expect(replies(w, 'req-1')).toHaveLength(1)
    expect(out(w).some((m) => m.type === 'agent_reply' && m.body?.text === 'Run the focused tests.')).toBe(false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a request from an unpaired phone is ignored', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-1', 'turn-1', KEY_B)
    await settle()
    expect(provider.calls).toHaveLength(0)
    expect(replies(w, 'req-1')).toHaveLength(0)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('stale turns, missing opt-in, other providers and active turns are refused without generation', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()

    ask(w, 's1', 'wrong-turn', 'turn-old')
    ask(w, 's1', 'no-opt-in', 'turn-1', KEY_A, { opt_in: false })
    ask(w, 's1', 'other-provider', 'turn-1', KEY_A, { provider: 'remote' })
    w.setActive('s1', true)
    ask(w, 's1', 'active', 'turn-1')
    w.setActive('s1', false)
    await settle()

    expect(provider.calls).toHaveLength(0)
    expect(replies(w, 'wrong-turn')[0].body.status).toBe('unavailable')
    expect(replies(w, 'wrong-turn')[0].body.error).toContain('latest completed turn')
    expect(replies(w, 'no-opt-in')[0].body.error).toContain('off')
    expect(replies(w, 'other-provider')[0].body.error).toContain('not supported')
    expect(replies(w, 'active')[0].body.error).toContain('active')
    for (const id of ['wrong-turn', 'no-opt-in', 'other-provider', 'active']) {
      expect(replies(w, id)[0].to).toEqual([KEY_A])
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('two chats in the same directory keep separate threads and turns', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-a')
    desktopSession(w, 's2', cwd, 'turn-b')
    await w.probePrediction()
    ask(w, 's1', 'req-a', 'turn-a')
    ask(w, 's2', 'req-b', 'turn-b')
    expect(provider.calls.map((c) => [c.sessionId, c.sourceTurnId])).toEqual([
      ['s1', 'turn-a'], ['s2', 'turn-b'],
    ])
    provider.resolvers[0]({ status: 'completed', text: 'For chat one.' })
    provider.resolvers[1]({ status: 'completed', text: 'For chat two.' })
    await settle()
    expect(replies(w, 'req-a')[0]).toMatchObject({
      session_id: 's1', to: [KEY_A], body: { text: 'For chat one.', source_turn_id: 'turn-a' },
    })
    expect(replies(w, 'req-b')[0]).toMatchObject({
      session_id: 's2', to: [KEY_A], body: { text: 'For chat two.', source_turn_id: 'turn-b' },
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('cancellation aborts generation and a later result is not delivered', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-1', 'turn-1')
    w.receive(msg('prediction_cancel', {
      request_id: 'req-1', source_turn_id: 'turn-1', provider: 'native',
    }, 's1'), KEY_A)
    await settle()
    // The cancelling phone already dismissed its UI and removed its waiter; the laptop stops
    // generation and sends no reply. A late result must not be delivered either.
    expect(provider.signals[0].aborted).toBe(true)
    expect(replies(w, 'req-1')).toHaveLength(0)

    provider.resolvers[0]({ status: 'completed', text: 'late' })
    await settle()
    expect(replies(w, 'req-1')).toHaveLength(0)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the request expiry stops generation and answers expired', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-exp', 'turn-1', KEY_A, { expires_at: Date.now() + 20 })
    await Bun.sleep(50)
    expect(provider.signals[0].aborted).toBe(true)
    expect(replies(w, 'req-exp')[0].body.status).toBe('expired')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('new input clears the completed turn and cancels in-flight work', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-1', 'turn-1')
    w.userPrompt({ session_id: 's1', cwd, text: 'A real next message', agent: 'codex', agent_desktop: true })
    await settle()
    expect(provider.signals[0].aborted).toBe(true)
    expect(replies(w, 'req-1')[0].body.status).toBe('cancelled')

    ask(w, 's1', 'req-2', 'turn-1')
    await settle()
    expect(provider.calls).toHaveLength(1)
    expect(replies(w, 'req-2')[0].body.status).toBe('unavailable')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('an unavailable runtime answers honestly and never calls the provider', async () => {
  const { w, provider } = watcher()
  provider.available = false
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-1', 'turn-1')
    await settle()
    expect(provider.calls).toHaveLength(0)
    expect(replies(w, 'req-1')[0].body).toMatchObject({
      status: 'unavailable',
      error: 'unsupported here',
    })
    const start = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1').at(-1)
    expect(start?.body.composer_predictions).toMatchObject({
      supported: true, available: false, reason: 'unsupported here',
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a stop without a turn id makes predictions unavailable, not inferred', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    w.stop({ session_id: 's1', cwd, text: '' })
    ask(w, 's1', 'req-1', 'turn-1')
    await settle()
    expect(provider.calls).toHaveLength(0)
    expect(replies(w, 'req-1')[0].body.status).toBe('unavailable')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

const visibleContext = () => [
  { role: 'user', text: 'Please fix the parser.' },
  { role: 'assistant', text: 'I fixed the parser and its tests.' },
]

test('independent generation uses the bounded phone context and is phone-bound', async () => {
  const { w, provider, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    await w.probeIndependentPrediction()
    const start = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1').at(-1)
    expect(start?.body.composer_predictions.providers.independent).toMatchObject({
      available: true, generates_text: true,
    })
    expect(start?.body.composer_predictions.providers.native).toMatchObject({ available: true })

    ask(w, 's1', 'req-i', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    expect(provider.calls).toHaveLength(0)
    expect(independent.calls).toHaveLength(1)
    expect(independent.calls[0]).toMatchObject({
      sessionId: 's1', sourceTurnId: 'turn-1', context: visibleContext(),
    })
    independent.resolvers[0]({ status: 'completed', text: 'Run the parser tests.' })
    await settle()
    const reply = replies(w, 'req-i')[0]
    expect(reply.body).toMatchObject({
      provider: 'independent', status: 'completed', text: 'Run the parser tests.',
    })
    expect(reply.to).toEqual([KEY_A])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('independent refuses an invalid or missing context before generation', async () => {
  const { w, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probeIndependentPrediction()
    const invalid: unknown[] = [
      undefined,
      [],
      [{ role: 'system', text: 'hidden' }],
      [{ role: 'user', text: '' }],
      [{ role: 'user', text: 'x'.repeat(4_001) }],
      Array.from({ length: 17 }, () => ({ role: 'user', text: 'x' })),
    ]
    let n = 0
    for (const context of invalid) {
      ask(w, 's1', `bad-${n++}`, 'turn-1', KEY_A, { provider: 'independent', context })
    }
    await settle()
    expect(independent.calls).toHaveLength(0)
    expect(replies(w, 'bad-0')[0].body.status).toBe('failed')
    expect(replies(w, 'bad-5')[0].body.status).toBe('failed')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('independent is honestly unavailable when the laptop has no endpoint configured', async () => {
  const { w, provider, independent } = watcher()
  independent.available = false
  independent.reason = 'Independent predictions need PERCH_INDEPENDENT_BASE_URL and PERCH_INDEPENDENT_MODEL on the computer.'
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    await w.probeIndependentPrediction()
    ask(w, 's1', 'req-i', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    await settle()
    expect(provider.calls).toHaveLength(0)
    expect(independent.calls).toHaveLength(0)
    expect(replies(w, 'req-i')[0].body).toMatchObject({
      provider: 'independent', status: 'unavailable', error: independent.reason,
    })
    const start = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1').at(-1)
    expect(start?.body.composer_predictions.providers.independent).toMatchObject({
      available: false, reason: independent.reason,
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('repeated independent requests for one turn coalesce into one model call', async () => {
  const { w, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probeIndependentPrediction()
    ask(w, 's1', 'req-1', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    ask(w, 's1', 'req-2', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    expect(independent.calls).toHaveLength(1)
    independent.resolvers[0]({ status: 'completed', text: 'One suggestion.' })
    await settle()
    expect(replies(w, 'req-1')[0].body).toMatchObject({ status: 'completed', text: 'One suggestion.' })
    expect(replies(w, 'req-2')[0].body).toMatchObject({ status: 'completed', text: 'One suggestion.' })
    expect(replies(w, 'req-1')[0].to).toEqual([KEY_A])
    expect(replies(w, 'req-2')[0].to).toEqual([KEY_A])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a rejected independent endpoint is advertised as unavailable after the reply', async () => {
  const { w, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probeIndependentPrediction()
    ask(w, 's1', 'req-1', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    independent.resolvers[0]({ status: 'unavailable', reason: 'The configured prediction endpoint rejected its API key.' })
    await settle()
    expect(replies(w, 'req-1')[0].body.status).toBe('unavailable')
    const start = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1').at(-1)
    expect(start?.body.composer_predictions.providers.independent).toMatchObject({
      available: false,
      reason: 'The configured prediction endpoint rejected its API key.',
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('native and independent requests for one turn are separate provider calls', async () => {
  const { w, provider, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    await w.probeIndependentPrediction()
    ask(w, 's1', 'req-n', 'turn-1')
    ask(w, 's1', 'req-i', 'turn-1', KEY_A, { provider: 'independent', context: visibleContext() })
    expect(provider.calls).toHaveLength(1)
    expect(independent.calls).toHaveLength(1)
    provider.resolvers[0]({ status: 'completed', text: 'Native suggestion' })
    independent.resolvers[0]({ status: 'completed', text: 'Independent suggestion' })
    await settle()
    expect(replies(w, 'req-n')[0].body).toMatchObject({ provider: 'native', text: 'Native suggestion' })
    expect(replies(w, 'req-i')[0].body).toMatchObject({ provider: 'independent', text: 'Independent suggestion' })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('the installed runtime is advertised honestly without a Desktop control socket', async () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-pred-real-'))
  const w = new Watcher(':memory:', { home })
  try {
    // No app-server control socket exists under this isolated home. The real provider probes
    // the installed CLI (a version check only; no model request) and must not claim support.
    w.predictionProvider = new CodexNativePredictionProvider({ homeDir: home, env: process.env })
    w.machine = 'test-machine'
    w.set('phones', JSON.stringify([{ name: 'phone-a', pubkey: KEY_A }]))
    const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
    try {
      w.sessionStart({ session_id: 's1', cwd, keys: null, agent: 'codex', agent_desktop: true })
      w.announce('s1')
      w.stop({ session_id: 's1', cwd, text: '', turn_id: 'turn-1' })
      await w.probePrediction()
      const body = out(w).filter((m) => m.type === 'session_start' && m.session_id === 's1').at(-1)?.body
      expect(body.composer_predictions).toMatchObject({ supported: true, available: false })
      expect(body.composer_predictions.reason).toBeTruthy()
      ask(w, 's1', 'req-real', 'turn-1')
      await settle()
      expect(replies(w, 'req-real')[0].body.status).toBe('unavailable')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  } finally {
    w.predictionProvider?.close?.()
    rmSync(home, { recursive: true, force: true })
  }
})
