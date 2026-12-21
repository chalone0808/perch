// Per-session model, reasoning effort and context usage read from the agent's own local files.
// The phone shows "used / max"; the values change on model switches and after every response, so
// the watcher refreshes them at each transcript read instead of snapshotting SessionStart.
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'

export type SessionContext = {
  model?: string
  effort?: string
  /// The effective context window in tokens. Omitted when the agent does not expose it locally.
  max?: number
  /// Tokens currently occupying the context (input + cached input; parser-specific).
  used?: number
}

// Transcripts can be large; the last response's usage/model is always near the end. Compressed
// Codex rollouts are decompressed whole because zstd is not seekable.
const TAIL_BYTES = 1 << 20

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

function compact(ctx: SessionContext): SessionContext {
  const out: SessionContext = {}
  if (ctx.model) out.model = ctx.model
  if (ctx.effort) out.effort = ctx.effort
  if (ctx.max !== undefined) out.max = ctx.max
  if (ctx.used !== undefined) out.used = ctx.used
  return out
}

function readTail(path: string): string {
  const size = statSync(path).size
  const start = Math.max(0, size - TAIL_BYTES)
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.alloc(size - start)
    readSync(fd, buf, 0, buf.length, start)
    return buf.toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/// The file as text; zstd-compressed Codex rollouts are decompressed and bounded like a tail read.
function textOf(path: string): string {
  const head = Buffer.alloc(4)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, head, 0, 4, 0)
  } finally {
    closeSync(fd)
  }
  // zstd frame magic; the extension alone is not trusted because Bun writes plain .jsonl too.
  if (head[0] === 0x28 && head[1] === 0xb5 && head[2] === 0x2f && head[3] === 0xfd) {
    const decompress = (Bun as unknown as { zstdDecompressSync?: (data: Buffer) => Uint8Array }).zstdDecompressSync
    if (typeof decompress !== 'function') return ''
    const raw = Buffer.from(decompress(readFileSync(path)))
    return raw.subarray(Math.max(0, raw.length - TAIL_BYTES)).toString('utf8')
  }
  return readTail(path)
}

const effortFromModel = (model: string): string | undefined => {
  const m = /-(low|medium|high|xhigh)$/i.exec(model)
  return m ? m[1]!.toLowerCase() : undefined
}

/// Context windows for Claude models Claude Code serves. The Claude 5 family defaults to a 1M
/// window; Haiku 4.5 and older models stay at 200K. Proxied or unknown names remain unknown.
function claudeWindow(model: string | undefined): number | undefined {
  if (!model) return undefined
  const m = model.toLowerCase().replace(/\[1m\]$/, '')
  if (/^claude-(fable|mythos|opus|sonnet|haiku)-5(?:$|-)/.test(m)) return 1_000_000
  if (/^claude-opus-4-(6|7|8)(?:$|-)/.test(m) || /^claude-sonnet-4-6(?:$|-)/.test(m)) return 1_000_000
  if (/^claude-(opus|sonnet|haiku)-(3|4)(?:$|-)/.test(m)) return 200_000
  return undefined
}

/// Claude Code: the last main-thread assistant record carries usage, the in-effect model and the
/// effort. `used` is Claude's own context formula: input + cache creation + cache read; output is
/// excluded (it becomes input on the next request). `[1m]` is the only local window hint; other
/// models need the statusLine capture, which v1 does not install.
function claudeContext(path: string): SessionContext | null {
  let out: SessionContext | null = null
  for (const line of textOf(path).split('\n')) {
    if (!line.includes('"assistant"')) continue
    let d: any
    try { d = JSON.parse(line) } catch { continue }
    if (d?.type !== 'assistant' || d.isSidechain) continue
    const usage = d.message?.usage
    if (!usage) continue
    const requested = typeof d.requestedModel === 'string' ? d.requestedModel : undefined
    const served = typeof d.message?.model === 'string' ? d.message.model : undefined
    // Keep the requested name: it carries the [1m] variant that the served name drops, so a
    // switch between the two is visible and the window is not carried over.
    const model = requested ?? served
    const used = (num(usage.input_tokens) ?? 0) + (num(usage.cache_creation_input_tokens) ?? 0) +
      (num(usage.cache_read_input_tokens) ?? 0)
    const ctx: SessionContext = compact({ model, used })
    if (typeof d.effort === 'string' && d.effort) ctx.effort = d.effort
    const window = claudeWindow(model) ?? claudeWindow(served)
    if (window !== undefined) ctx.max = window
    if (requested?.toLowerCase().endsWith('[1m]')) ctx.max = 1_000_000
    out = ctx
  }
  return out
}

/// Codex CLI and the ChatGPT app: the rollout records the model/effort per turn and a token_count
/// after every model response. `model_context_window` is the effective window (95% of the catalog
/// value); `last_token_usage.total_tokens` is this request's context, not the cumulative total.
function codexContext(path: string): SessionContext | null {
  let model: string | undefined
  let effort: string | undefined
  let max: number | undefined
  let used: number | undefined
  const setModel = (value: unknown) => {
    if (typeof value !== 'string' || !value || value === model) return
    // A tail may start with usage from the previous turn before its first model record.
    model = value
    effort = max = used = undefined
  }
  for (const line of textOf(path).split('\n')) {
    if (!line.includes('token_count') && !line.includes('turn_context') &&
        !line.includes('thread_settings_applied') && !line.includes('token_usage_record')) continue
    let d: any
    try { d = JSON.parse(line) } catch { continue }
    const p = d?.payload ?? {}
    if (d?.type === 'turn_context') {
      setModel(p.model)
      const e = typeof p.effort === 'string' ? p.effort
        : typeof p.reasoning_effort === 'string' ? p.reasoning_effort : undefined
      if (e) effort = e
      continue
    }
    if (d?.type === 'thread_settings_applied') {
      const s = p.thread_settings ?? {}
      setModel(s.model)
      const e = typeof s.reasoning_effort === 'string' ? s.reasoning_effort
        : typeof s.effort === 'string' ? s.effort : undefined
      if (e) effort = e
      continue
    }
    if (d?.type === 'token_usage_record' || p?.type === 'token_usage_record') {
      const u = p?.usage ?? p?.turn_token_usage
      if (u?.total_tokens != null) used = num(u.total_tokens) ?? used
      continue
    }
    const info = p?.type === 'token_count' ? (p.info ?? p) : d?.type === 'token_count' ? (p.info ?? p) : undefined
    if (!info) continue
    if (info.last_token_usage?.total_tokens != null) used = num(info.last_token_usage.total_tokens) ?? used
    if (info.model_context_window != null) max = num(info.model_context_window) ?? max
  }
  return model || effort || max !== undefined || used !== undefined ? compact({ model, effort, max, used }) : null
}

/// agy and the Antigravity IDE: each PLANNER_RESPONSE step carries the effort-qualified model and
/// its token counts. No local device exposes the IDE's context window, so `max` stays unknown.
function antigravityContext(path: string): SessionContext | null {
  let out: SessionContext | null = null
  for (const line of textOf(path).split('\n')) {
    if (!line.includes('PLANNER_RESPONSE')) continue
    let d: any
    try { d = JSON.parse(line) } catch { continue }
    if (d?.source !== 'MODEL' || d?.type !== 'PLANNER_RESPONSE') continue
    const model = typeof d.model === 'string' ? d.model : undefined
    const used = (num(d.input_tokens) ?? 0) + (num(d.cache_read_tokens) ?? 0) + (num(d.output_tokens) ?? 0)
    const ctx: SessionContext = compact({ model, used })
    const effort = model ? effortFromModel(model) : undefined
    if (effort) ctx.effort = effort
    out = ctx
  }
  return out
}

const cache = new Map<string, { stamp: string; ctx: SessionContext | null }>()

/// Forget cached parses. Tests rewrite fixtures in place; the watcher never needs this.
export function resetContextCache(): void {
  cache.clear()
}

/// The current context for a session, or null when the agent/path is unsupported or unreadable.
/// Parsing is cached by file mtime+size so repeated hooks between responses cost one stat().
export function contextFromTranscript(path: string, agent: string | null | undefined): SessionContext | null {
  const kind = (agent ?? '').toLowerCase()
  const parse = kind === 'claude' ? claudeContext
    : kind === 'codex' ? codexContext
      : kind === 'agy' || kind === 'antigravity' ? antigravityContext
        : null
  if (!parse) return null
  let stamp: string
  try {
    const st = statSync(path)
    stamp = `${st.size}:${st.mtimeMs}`
  } catch { return null }
  const key = `${kind}\0${path}`
  const hit = cache.get(key)
  if (hit && hit.stamp === stamp) return hit.ctx
  let ctx: SessionContext | null = null
  try { ctx = parse(path) } catch { ctx = null }
  cache.set(key, { stamp, ctx })
  return ctx
}
