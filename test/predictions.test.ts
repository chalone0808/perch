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
      ...(this.available
        ? { model: `${this.id}-model`, endpoint: `https://${this.id}.example/v1/chat/completions` }
        : {}),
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

test('a genuine completed ChatGPT app turn yields one phone-bound suggestion', async () => {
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

test('missing, nonfinite and already-elapsed deadlines never start generation', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    // A valid request for the current turn whose deadline already passed must not be refreshed
    // into a new 8-second window.
    ask(w, 's1', 'elapsed', 'turn-1', KEY_A, { expires_at: Date.now() - 60_000 })
    ask(w, 's1', 'missing', 'turn-1', KEY_A, { expires_at: undefined })
    ask(w, 's1', 'nonfinite', 'turn-1', KEY_A, { expires_at: 'soon' })
    await settle()
    expect(provider.calls).toHaveLength(0)
    for (const id of ['elapsed', 'missing', 'nonfinite']) {
      const [reply] = replies(w, id)
      expect(reply.body.status).toBe('expired')
      expect(reply.body.text).toBeUndefined()
      expect(reply.to).toEqual([KEY_A])
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('coalescing never extends an earlier requester deadline', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    const deadline = Date.now() + 40
    ask(w, 's1', 'early', 'turn-1', KEY_A, { expires_at: deadline })
    // The second request asks for a much later deadline; it joins the same operation but must not
    // push the shared expiry (or the provider call) past the first requester's window.
    ask(w, 's1', 'late', 'turn-1', KEY_A, { expires_at: Date.now() + 10_000 })
    expect(provider.calls).toHaveLength(1)
    expect(provider.calls[0].deadline).toBeLessThanOrEqual(deadline)
    await Bun.sleep(80)
    expect(provider.signals[0].aborted).toBe(true)
    expect(replies(w, 'early')[0].body.status).toBe('expired')
    expect(replies(w, 'late')[0].body.status).toBe('expired')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a late completion cannot settle a replacement request', async () => {
  const { w, provider } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probePrediction()
    ask(w, 's1', 'req-old', 'turn-1')
    w.receive(msg('prediction_cancel', {
      request_id: 'req-old', source_turn_id: 'turn-1', provider: 'native',
    }, 's1'), KEY_A)
    await settle()
    // A new request for the same turn reuses the coalescing key. The first operation's late
    // completion must not resolve the replacement.
    ask(w, 's1', 'req-new', 'turn-1')
    expect(provider.calls).toHaveLength(2)
    provider.resolvers[0]({ status: 'completed', text: 'old late result' })
    await settle()
    expect(replies(w, 'req-new')).toHaveLength(0)
    provider.resolvers[1]({ status: 'completed', text: 'new result' })
    await settle()
    expect(replies(w, 'req-new')).toHaveLength(1)
    expect(replies(w, 'req-new')[0].body).toMatchObject({ status: 'completed', text: 'new result' })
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

test('prediction context is never persisted, and old inbox bodies are scrubbed on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-pred-db-'))
  const dbPath = join(dir, 'perch.db')
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  const marker = 'PREDICTION-CONTEXT-MARKER'
  const context = (suffix: string) => [
    { role: 'user', text: `Please continue ${marker}-${suffix}.` },
    { role: 'assistant', text: `Finished ${marker}-${suffix}.` },
  ]
  const request = (inboxId: string, requestId: string, suffix: string): Msg => msg('prediction_request', {
    request_id: requestId, source_turn_id: 'turn-1', provider: 'independent', opt_in: true,
    expires_at: Date.now() + 8_000, context: context(suffix),
  }, 's1', inboxId)
  let w: Watcher | null = new Watcher(dbPath, { home: HOME })
  try {
    w.machine = 'test-machine'
    w.set('phones', JSON.stringify([{ name: 'phone-a', pubkey: KEY_A }]))
    const independent = new FakeProvider('independent')
    w.predictionProvider = new FakeProvider('native') as any
    w.independentPredictionProvider = independent as any
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probeIndependentPrediction()

    const completed = request('inbox-complete', 'req-complete', 'complete')
    const cancelled = request('inbox-cancel', 'req-cancel', 'cancel')
    w.receive(completed, KEY_A)
    w.receive(cancelled, KEY_A)
    expect(independent.calls).toHaveLength(2)
    independent.resolvers[0]({ status: 'completed', text: 'One suggestion.' })
    w.receive(msg('prediction_cancel', {
      request_id: 'req-cancel', source_turn_id: 'turn-1', provider: 'independent',
    }, 's1'), KEY_A)
    await settle()
    expect(out(w).some((m) => m.type === 'composer_prediction' && m.body?.text === 'One suggestion.')).toBe(true)

    // Even before a restart, no persisted request row contains the transcript.
    const persisted = () => JSON.stringify(
      w!.db.query(`select body from inbox where type = 'prediction_request'`).all(),
    )
    expect(persisted()).not.toContain(marker)
    expect(persisted()).not.toContain('context')

    // Simulate an inbox written by an older client plus a reply interrupted by a crash.
    w.db.run('insert into inbox values (?, ?, ?, ?, ?)', [
      'legacy', 's1', 'prediction_request',
      JSON.stringify({ request_id: 'legacy', source_turn_id: 'turn-1', provider: 'independent', context: context('legacy') }),
      'done',
    ])
    w.db.run('insert into outbox (id, json, relay_acked, created) values (?, ?, 0, ?)', [
      'stale-reply',
      JSON.stringify({ id: 'stale-reply', type: 'composer_prediction', session_id: 's1', body: { text: 'stale' }, ts: '' }),
      Date.now(),
    ])
    w.db.close()

    w = new Watcher(dbPath, { home: HOME })
    const afterRestart = JSON.stringify(
      w.db.query(`select body from inbox where type = 'prediction_request'`).all(),
    )
    expect(afterRestart).not.toContain(marker)
    expect(afterRestart).toContain('receipt')
    expect(w.db.query(`select count(*) n from outbox where json_extract(json, '$.type') = 'composer_prediction'`).get())
      .toEqual({ n: 0 })

    // The receipt still suppresses an at-least-once retry of the same message id after restart.
    w.machine = 'test-machine'
    w.set('phones', JSON.stringify([{ name: 'phone-a', pubkey: KEY_A }]))
    const replayProvider = new FakeProvider('independent')
    w.predictionProvider = new FakeProvider('native') as any
    w.independentPredictionProvider = replayProvider as any
    w.receive(completed, KEY_A)
    await settle()
    expect(replayProvider.calls).toHaveLength(0)
  } finally {
    try { w?.db.close() } catch {}
    rmSync(cwd, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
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
      model: 'independent-model', endpoint: 'https://independent.example/v1/chat/completions',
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

test('two phones with different contexts never share a model call or a result', async () => {
  const { w, independent } = watcher()
  const cwd = mkdtempSync(join(tmpdir(), 'perch-pred-cwd-'))
  try {
    w.set('phones', JSON.stringify([
      { name: 'phone-a', pubkey: KEY_A }, { name: 'phone-b', pubkey: KEY_B },
    ]))
    desktopSession(w, 's1', cwd, 'turn-1')
    await w.probeIndependentPrediction()
    const contextA = [{ role: 'user', text: 'Context from phone A.' }]
    const contextB = [{ role: 'user', text: 'Context from phone B.' }]

    ask(w, 's1', 'req-a', 'turn-1', KEY_A, { provider: 'independent', context: contextA })
    ask(w, 's1', 'req-b', 'turn-1', KEY_B, { provider: 'independent', context: contextB })
    // A genuine retry of A's exact operation joins its call instead of asking the model again.
    ask(w, 's1', 'req-a2', 'turn-1', KEY_A, { provider: 'independent', context: contextA })

    expect(independent.calls).toHaveLength(2)
    expect(independent.calls.map((c) => c.callerId)).toEqual([KEY_A, KEY_B])
    expect(independent.calls.map((c) => c.context?.[0]?.text))
      .toEqual(['Context from phone A.', 'Context from phone B.'])

    // Only A's carrier is settled; B is still waiting and must not receive A's marker.
    independent.resolvers[0]({ status: 'completed', text: 'Suggestion for A.' })
    await settle()
    expect(replies(w, 'req-a')[0].body).toMatchObject({ status: 'completed', text: 'Suggestion for A.' })
    expect(replies(w, 'req-a2')[0].body).toMatchObject({ status: 'completed', text: 'Suggestion for A.' })
    expect(replies(w, 'req-a2')[0].to).toEqual([KEY_A])
    expect(replies(w, 'req-b')).toHaveLength(0)

    independent.resolvers[1]({ status: 'completed', text: 'Suggestion for B.' })
    await settle()
    expect(replies(w, 'req-b')[0].body).toMatchObject({ status: 'completed', text: 'Suggestion for B.' })
    expect(replies(w, 'req-b')[0].to).toEqual([KEY_B])
    expect(replies(w, 'req-a').every((m) => m.body.text === 'Suggestion for A.')).toBe(true)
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

test('the installed runtime is advertised honestly without a ChatGPT app control socket', async () => {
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
