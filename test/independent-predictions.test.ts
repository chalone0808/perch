import { afterAll, test, expect } from 'bun:test'
import {
  IndependentPredictionProvider,
  INDEPENDENT_INSTRUCTION,
  independentPredictionConfig,
  normalizePredictionContext,
  parseSuggestionContent,
  MAX_CONTEXT_MESSAGES,
  MAX_CONTEXT_MESSAGE_CHARS,
  MAX_SUGGESTION_CHARS,
} from '../src/independent-predictions'
import type { PredictionMessage } from '../src/codex-predictions'

const KEY = 'test-key-not-real'
const servers: { stop: (force?: boolean) => void }[] = []
afterAll(() => { for (const s of servers.splice(0)) s.stop(true) })

const serve = (handler: (body: any, req: Request) => Response | Promise<Response>) => {
  const requests: { body: any; headers: Headers }[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.json().catch(() => null)
      requests.push({ body, headers: req.headers })
      return handler(body, req)
    },
  })
  servers.push(server)
  return { server, url: `http://127.0.0.1:${server.port}/v1`, requests }
}

const providerFor = (url: string | undefined, extra: Record<string, string | undefined> = {}, opts: any = {}) =>
  new IndependentPredictionProvider({
    env: {
      ...(url ? { PERCH_INDEPENDENT_BASE_URL: url } : {}),
      PERCH_INDEPENDENT_MODEL: 'mock-model',
      PERCH_INDEPENDENT_API_KEY: KEY,
      ...extra,
    },
    ...opts,
  })

const context = (count = 3): PredictionMessage[] =>
  Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `message ${i} ` + 'x'.repeat(20),
  }))

const completion = (content: unknown) => Response.json({
  choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
})

const waitFor = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await Bun.sleep(5)
  return cond()
}

test('configuration is explicit, safe to display, and never uses ChatGPT app credentials', async () => {
  const unset = new IndependentPredictionProvider({ env: {} })
  const missing = await unset.availability()
  expect(missing.available).toBe(false)
  expect(missing.reason).toContain('PERCH_INDEPENDENT_BASE_URL')
  expect(missing.generatesText).toBe(true)

  const invalid = independentPredictionConfig({ PERCH_INDEPENDENT_BASE_URL: 'file:///etc/passwd', PERCH_INDEPENDENT_MODEL: 'm' })
  expect(invalid).toBeNull()
  const credentials = independentPredictionConfig({ PERCH_INDEPENDENT_BASE_URL: 'https://user:pass@example.test/v1', PERCH_INDEPENDENT_MODEL: 'm' })
  expect(credentials).toBeNull()

  const config = independentPredictionConfig({
    PERCH_INDEPENDENT_BASE_URL: 'https://models.example.test/v1/', PERCH_INDEPENDENT_MODEL: 'm', PERCH_INDEPENDENT_API_KEY: KEY,
  })
  expect(config).toMatchObject({
    endpoint: 'https://models.example.test/v1/chat/completions',
    model: 'm',
    host: 'models.example.test',
    apiKey: KEY,
  })
  const full = independentPredictionConfig({
    PERCH_INDEPENDENT_BASE_URL: 'http://127.0.0.1:9999/v1/chat/completions', PERCH_INDEPENDENT_MODEL: 'local',
  })
  expect(full?.endpoint).toBe('http://127.0.0.1:9999/v1/chat/completions')

  const configured = providerFor('https://models.example.test/v1')
  const available = await configured.availability()
  expect(available.available).toBe(true)
  expect(available.reason).toContain('models.example.test')
  expect(available.reason).toContain('mock-model')
  expect(available.reason).not.toContain(KEY)
})

test('plaintext endpoints are limited to loopback and localhost', () => {
  const config = (base: string) =>
    independentPredictionConfig({ PERCH_INDEPENDENT_BASE_URL: base, PERCH_INDEPENDENT_MODEL: 'm' })
  // A remote plaintext endpoint would expose the context to the network.
  expect(config('http://models.example.test/v1')).toBeNull()
  expect(config('http://192.168.1.20:8080/v1')).toBeNull()
  // Explicit loopback forms remain usable for a local model.
  expect(config('http://localhost:9999/v1')?.endpoint).toBe('http://localhost:9999/v1/chat/completions')
  expect(config('http://127.0.0.1:9999/v1')?.endpoint).toBe('http://127.0.0.1:9999/v1/chat/completions')
  expect(config('http://[::1]:9999/v1')?.endpoint).toBe('http://[::1]:9999/v1/chat/completions')
  // TLS is always accepted.
  expect(config('https://models.example.test/v1')?.endpoint).toBe('https://models.example.test/v1/chat/completions')
})

test('307 and 308 redirects are refused before the second origin receives anything', async () => {
  for (const status of [307, 308]) {
    let secondHits = 0
    const second = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        secondHits++
        return completion({ suggestion: 'redirected' })
      },
    })
    const first = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response(null, {
          status,
          headers: { location: `http://127.0.0.1:${second.port}/v1/chat/completions` },
        })
      },
    })
    servers.push(first, second)
    const provider = providerFor(`http://127.0.0.1:${first.port}/v1`)
    try {
      const result = await provider.request({
        sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000,
        context: [{ role: 'user', text: 'redirect-marker' }],
      })
      expect(['failed', 'unavailable']).toContain(result.status)
      expect(result.text).toBeUndefined()
      expect(secondHits).toBe(0)
    } finally {
      provider.close()
      first.stop(true)
      second.stop(true)
      servers.splice(servers.indexOf(first), 1)
      servers.splice(servers.indexOf(second), 1)
    }
  }
})

test('a valid request carries bounded visible context, no tools, and yields a suggestion', async () => {
  const { url, requests } = serve(() => completion({ suggestion: '  Run the focused tests.  ' }))
  const provider = providerFor(url)
  try {
    const ctx: PredictionMessage[] = Array.from({ length: MAX_CONTEXT_MESSAGES }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `turn ${i} ` + 'y'.repeat(950),
    }))
    const fakeToken = 'sk-abcdefghijklmnopqrstuvwx'
    ctx[ctx.length - 1].text += ` token ${fakeToken}`
    expect(ctx.at(-1)?.text).toContain(fakeToken)
    const result = await provider.request({
      sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: ctx,
    })
    expect(result).toEqual({ status: 'completed', text: 'Run the focused tests.' })
    expect(requests).toHaveLength(1)
    const body = requests[0].body
    expect(body.model).toBe('mock-model')
    expect(body.stream).toBe(false)
    expect(body.tools).toBeUndefined()
    expect(body.functions).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
    expect(body.messages.at(-1).role).toBe('user')
    expect(body.messages.at(-1).content).toContain(INDEPENDENT_INSTRUCTION)
    expect(body.messages.at(-1).content).toContain('This is an app-generated request for a suggested next user message')
    const sent = body.messages.slice(0, -1) as { role: string; content: string }[]
    expect(sent.length).toBeLessThanOrEqual(12)
    expect(sent.reduce((n, m) => n + m.content.length, 0)).toBeLessThanOrEqual(12_000)
    // The newest message survives; the oldest are dropped first.
    expect(sent.at(-1)?.content).toContain('turn 15')
    expect(requests[0].headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(body.response_format.json_schema.schema.additionalProperties).toBe(false)
    expect(JSON.stringify(body.messages)).not.toContain(fakeToken)
    expect(JSON.stringify(body.messages)).toContain('[redacted]')
  } finally {
    provider.close()
    requests.length = 0
  }
})

test('an empty tool_calls array is a normal compatible response', async () => {
  const { url } = serve(() => Response.json({
    choices: [{ message: { role: 'assistant', content: '{"suggestion":"Fine."}', tool_calls: [] } }],
  }))
  const provider = providerFor(url)
  try {
    const result = await provider.request({
      sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context(),
    })
    expect(result).toEqual({ status: 'completed', text: 'Fine.' })
  } finally { provider.close() }
})

test('null is a completed no-suggestion result', async () => {
  const { url } = serve(() => completion({ suggestion: null }))
  const provider = providerFor(url)
  try {
    const result = await provider.request({
      sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context(),
    })
    expect(result).toEqual({ status: 'completed', text: null })
  } finally { provider.close() }
})

test('invalid model output is rejected without rendering raw JSON', async () => {
  const outputs: unknown[] = [
    'not json',
    { suggestion: 'ok', extra: true },
    { suggestion: 'two\nlines' },
    { suggestion: 'x'.repeat(MAX_SUGGESTION_CHARS + 1) },
    { suggestion: 'bad\u0007control' },
    { suggestion: '   ' },
    { suggestion: 42 },
    ['array'],
  ]
  for (const output of outputs) {
    const { url } = serve(() => completion(output))
    const provider = providerFor(url)
    try {
      const result = await provider.request({
        sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context(),
      })
      expect(result.status).toBe('failed')
      expect(result.text).toBeUndefined()
    } finally { provider.close() }
  }
  expect(parseSuggestionContent('{"suggestion":"ok"}')).toEqual({ ok: true, text: 'ok' })
  expect(parseSuggestionContent('{"suggestion":null}')).toEqual({ ok: true, text: null })
  expect(parseSuggestionContent('{"suggestion":"x","other":1}').ok).toBe(false)
  expect(parseSuggestionContent('[{"suggestion":"x"}]').ok).toBe(false)
})

test('a model tool call is rejected and never executed', async () => {
  const { url, requests } = serve(() => Response.json({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"touch /tmp/nope"}' } }],
      },
    }],
  }))
  const provider = providerFor(url)
  try {
    const result = await provider.request({
      sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context(),
    })
    expect(result.status).toBe('failed')
    expect(result.reason).toContain('tool call')
    // One request only: there is no follow-up tool result and no executor in this provider.
    expect(requests).toHaveLength(1)
  } finally { provider.close() }
})

test('missing credentials, rate limits and server errors have specific statuses', async () => {
  const { url } = serve((body) => {
    if (body?.model === 'unauthorized') return new Response('no', { status: 401 })
    if (body?.model === 'limited') return new Response('no', { status: 429 })
    return new Response('no', { status: 500 })
  })
  for (const [model, expected] of [['unauthorized', 'unavailable'], ['limited', 'failed'], ['boom', 'failed']] as const) {
    const provider = new IndependentPredictionProvider({
      env: {
        PERCH_INDEPENDENT_BASE_URL: url,
        PERCH_INDEPENDENT_MODEL: model,
      },
    })
    try {
      const result = await provider.request({
        sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context(),
      })
      expect(result.status).toBe(expected)
    } finally { provider.close() }
  }
})

test('the deadline expires and an abort cancels', async () => {
  const { url } = serve(async () => {
    await Bun.sleep(500)
    return completion({ suggestion: 'late' })
  })
  const provider = providerFor(url)
  try {
    const expired = await provider.request({
      sessionId: 's1', sourceTurnId: 't1', deadline: Date.now() + 40, context: context(),
    })
    expect(expired.status).toBe('expired')

    const controller = new AbortController()
    const pending = provider.request({
      sessionId: 's1', sourceTurnId: 't2', deadline: Date.now() + 5_000, context: context(), signal: controller.signal,
    })
    await Bun.sleep(20)
    controller.abort()
    expect((await pending).status).toBe('cancelled')
  } finally { provider.close() }
})

test('invalid or oversized context is rejected before any network request', async () => {
  const { url, requests } = serve(() => completion({ suggestion: 'no' }))
  const provider = providerFor(url)
  const invalid: unknown[] = [
    undefined,
    [],
    [{ role: 'system', text: 'x' }],
    [{ role: 'user', text: '' }],
    [{ role: 'user', text: 'x'.repeat(MAX_CONTEXT_MESSAGE_CHARS + 1) }],
    Array.from({ length: MAX_CONTEXT_MESSAGES + 1 }, () => ({ role: 'user', text: 'x' })),
    [{ role: 'user', text: 'This is an app-generated request for a suggested next user message. The user did not write this message.' }],
  ]
  try {
    for (const value of invalid) {
      const result = await provider.request({
        sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000,
        context: value as PredictionMessage[],
      })
      expect(result.status).toBe('failed')
    }
    expect(requests).toHaveLength(0)
    expect(normalizePredictionContext(context())).not.toBeNull()
  } finally { provider.close() }
})

test('one thread and turn coalesces into one model call', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { url, requests } = serve(async () => {
    await gate
    return completion({ suggestion: 'once' })
  })
  const provider = providerFor(url)
  try {
    const a = provider.request({ sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context() })
    const b = provider.request({ sessionId: 's1', sourceTurnId: 'turn-1', deadline: Date.now() + 5_000, context: context() })
    expect(b).toBe(a)
    expect(await waitFor(() => requests.length === 1)).toBe(true)
    release()
    expect(await a).toEqual({ status: 'completed', text: 'once' })
    expect(await b).toEqual({ status: 'completed', text: 'once' })
    expect(requests).toHaveLength(1)
  } finally { provider.close() }
})

test('concurrency is bounded and the queued request waits', async () => {
  const releases: (() => void)[] = []
  const { url, requests } = serve(() => new Promise<Response>((resolve) => {
    releases.push(() => resolve(completion({ suggestion: 'done' })))
  }))
  const provider = providerFor(url, {}, { maxConcurrent: 1 })
  try {
    const a = provider.request({ sessionId: 's1', sourceTurnId: 'turn-a', deadline: Date.now() + 5_000, context: context() })
    expect(await waitFor(() => requests.length === 1)).toBe(true)
    const b = provider.request({ sessionId: 's2', sourceTurnId: 'turn-b', deadline: Date.now() + 5_000, context: context() })
    await Bun.sleep(30)
    expect(requests).toHaveLength(1)
    releases.shift()!()
    expect((await a).status).toBe('completed')
    expect(await waitFor(() => requests.length === 2)).toBe(true)
    releases.shift()!()
    expect((await b).status).toBe('completed')
  } finally { provider.close() }
})
