// A local mock of the model APIs Perch's agents speak, for end-to-end tests without real
// credentials or tokens. Run it with Bun and point each agent at it:
//
//   bun test/mock-agent-api.ts                    # http://127.0.0.1:8787
//
//   Claude Code: ANTHROPIC_BASE_URL=http://127.0.0.1:8787 ANTHROPIC_AUTH_TOKEN=mock
//   Codex:       [model_providers.mock] base_url = "http://127.0.0.1:8787/v1", env_key = "MOCK_API_KEY"
//   agy/Gemini:  GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:8787 GEMINI_API_KEY=mock
//                plus {"modelProvider":"gemini"} in ~/.gemini/antigravity-cli/settings.json
//
// It answers every request with one short text message, streams it in the protocol's native
// event shape, and logs each request as JSONL for assertions. No tool calls are emitted yet.
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const PORT = Number(process.env.MOCK_PORT ?? 8787)
const HOST = process.env.MOCK_HOST ?? '127.0.0.1'
const LOG = process.env.MOCK_LOG ?? ''
const REPLY_PREFIX = process.env.MOCK_REPLY ?? 'Mock agent reply'

if (LOG) mkdirSync(dirname(LOG), { recursive: true })
const log = (entry: Record<string, unknown>) => {
  if (!LOG) return
  try { appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n') } catch {}
}

/// Last user text in the request, whichever protocol it came in.
function lastUserText(body: any): string {
  if (Array.isArray(body?.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i--) {
      const m = body.messages[i]
      if (m?.role !== 'user') continue
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) {
        return m.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n')
      }
    }
  }
  if (Array.isArray(body?.input)) {
    for (let i = body.input.length - 1; i >= 0; i--) {
      const m = body.input[i]
      if (m?.role !== 'user' && m?.type !== 'message') continue
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) {
        return m.content.filter((c: any) => c?.type === 'input_text' || c?.type === 'text')
          .map((c: any) => c.text).join('\n')
      }
    }
  }
  if (typeof body?.input === 'string') return body.input
  if (Array.isArray(body?.contents)) {
    for (let i = body.contents.length - 1; i >= 0; i--) {
      const c = body.contents[i]
      if (c?.role && c.role !== 'user') continue
      if (Array.isArray(c?.parts)) return c.parts.map((p: any) => p?.text ?? '').join('\n')
    }
  }
  return ''
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 160)
const replyFor = (text: string) => `${REPLY_PREFIX}: ${oneLine(text) || 'hello'}`

const sse = (event: string | null, data: unknown) =>
  `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`

function anthropicStream(model: string, text: string): Response {
  const id = `msg_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`
  const chunks = [text.slice(0, Math.ceil(text.length / 2)), text.slice(Math.ceil(text.length / 2))]
  let out = ''
  out += sse('message_start', {
    type: 'message_start',
    message: {
      id, type: 'message', role: 'assistant', content: [], model,
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 32, output_tokens: 1 },
    },
  })
  out += sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  out += sse('ping', { type: 'ping' })
  for (const chunk of chunks) {
    if (!chunk) continue
    out += sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } })
  }
  out += sse('content_block_stop', { type: 'content_block_stop', index: 0 })
  out += sse('message_delta', {
    type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: Math.ceil(text.length / 4) },
  })
  out += sse('message_stop', { type: 'message_stop' })
  return new Response(out, { headers: { 'content-type': 'text/event-stream' } })
}

function anthropicJson(model: string, text: string): Response {
  return Response.json({
    id: `msg_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`,
    type: 'message', role: 'assistant', model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 32, output_tokens: Math.ceil(text.length / 4) },
  })
}

function responsesStream(model: string, text: string): Response {
  const rid = `resp_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`
  const mid = `msg_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`
  const base = { id: rid, object: 'response', created_at: Math.floor(Date.now() / 1000), model }
  const item = { id: mid, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
  const completed = {
    ...base, status: 'completed', output: [item],
    usage: { input_tokens: 32, input_tokens_details: { cached_tokens: 0 }, output_tokens: Math.ceil(text.length / 4), output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 32 + Math.ceil(text.length / 4) },
  }
  let out = ''
  out += sse('response.created', { type: 'response.created', response: { ...base, status: 'in_progress', output: [] } })
  out += sse('response.in_progress', { type: 'response.in_progress', response: { ...base, status: 'in_progress', output: [] } })
  out += sse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { id: mid, type: 'message', status: 'in_progress', role: 'assistant', content: [] } })
  out += sse('response.content_part.added', { type: 'response.content_part.added', item_id: mid, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
  out += sse('response.output_text.delta', { type: 'response.output_text.delta', item_id: mid, output_index: 0, content_index: 0, delta: text })
  out += sse('response.output_text.done', { type: 'response.output_text.done', item_id: mid, output_index: 0, content_index: 0, text })
  out += sse('response.content_part.done', { type: 'response.content_part.done', item_id: mid, output_index: 0, content_index: 0, part: { type: 'output_text', text, annotations: [] } })
  out += sse('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item })
  out += sse('response.completed', { type: 'response.completed', response: completed })
  return new Response(out, { headers: { 'content-type': 'text/event-stream' } })
}

function responsesJson(model: string, text: string): Response {
  const item = { id: `msg_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
  return Response.json({
    id: `resp_mock_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`,
    object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model,
    output: [item],
    usage: { input_tokens: 32, input_tokens_details: { cached_tokens: 0 }, output_tokens: Math.ceil(text.length / 4), output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 32 + Math.ceil(text.length / 4) },
  })
}

function geminiChunk(model: string, parts: unknown[], finish: string | null): Response {
  return Response.json({
    candidates: [{ content: { role: 'model', parts }, ...(finish ? { finishReason: finish } : {}) }],
    usageMetadata: { promptTokenCount: 32, candidatesTokenCount: 8, totalTokenCount: 40 },
    modelVersion: model,
  })
}

function geminiStream(model: string, text: string): Response {
  const half = Math.ceil(text.length / 2)
  let out = ''
  out += `data: ${JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: text.slice(0, half) }] } }],
    usageMetadata: { promptTokenCount: 32, candidatesTokenCount: 4, totalTokenCount: 36 }, modelVersion: model,
  })}\n\n`
  out += `data: ${JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: text.slice(half) }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 32, candidatesTokenCount: 8, totalTokenCount: 40 }, modelVersion: model,
  })}\n\n`
  return new Response(out, { headers: { 'content-type': 'text/event-stream' } })
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname
    if (req.method === 'GET' && (path === '/health' || path === '/')) {
      return Response.json({ ok: true, service: 'mock-agent-api', port: PORT })
    }
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    const model = String((body as any).model ?? url.pathname.match(/models\/([^:]+)/)?.[1] ?? 'mock-model')
    const text = replyFor(lastUserText(body))
    log({ method: req.method, path, model, prompt: oneLine(lastUserText(body)), auth: req.headers.get('authorization') ? 'bearer' : null, apiKey: req.headers.get('x-api-key') ?? req.headers.get('x-goog-api-key') ? 'key' : null })

    // Anthropic Messages API (Claude Code).
    if (path.endsWith('/v1/messages') || path.endsWith('/messages')) {
      if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 32 })
      return (body as any).stream === false ? anthropicJson(model, text) : anthropicStream(model, text)
    }
    if (path.endsWith('/count_tokens')) return Response.json({ input_tokens: 32 })
    if (/\/v1\/models\/?$/.test(path)) {
      return Response.json({ data: [{ id: model, type: 'model', display_name: model, created_at: new Date().toISOString() }], has_more: false })
    }

    // OpenAI Responses API (Codex).
    if (path.endsWith('/v1/responses') || path.endsWith('/responses')) {
      return (body as any).stream === false ? responsesJson(model, text) : responsesStream(model, text)
    }

    // Gemini generateContent (agy).
    if (path.includes(':streamGenerateContent')) {
      return url.searchParams.get('alt') === 'sse' ? geminiStream(model, text) : geminiChunk(model, [{ text }], 'STOP')
    }
    if (path.includes(':generateContent')) return geminiChunk(model, [{ text }], 'STOP')

    log({ method: req.method, path, error: 'unknown endpoint' })
    return Response.json({ error: { type: 'not_found', message: `mock has no route for ${path}` } }, { status: 404 })
  },
})

console.error(`mock-agent-api listening on http://${HOST}:${server.port}`)
