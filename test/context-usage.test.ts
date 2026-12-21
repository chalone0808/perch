import { beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contextFromTranscript, resetContextCache } from '../src/context-usage'

const dir = mkdtempSync(join(tmpdir(), 'perch-context-'))
const line = (value: unknown) => JSON.stringify(value)

beforeEach(() => resetContextCache())

test('Claude takes the last main-thread assistant usage and the [1m] window', () => {
  const path = join(dir, 'claude.jsonl')
  writeFileSync(path, [
    line({
      type: 'assistant', isSidechain: false, requestedModel: 'claude-old', effort: 'medium',
      message: { model: 'claude-old', usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 9 } },
    }),
    line({
      type: 'assistant', isSidechain: true,
      message: { model: 'sidechain', usage: { input_tokens: 999, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } },
    }),
    line({
      type: 'assistant', isSidechain: false, requestedModel: 'deepseek-v4-1-flash-261017[1m]', effort: 'high',
      message: { model: 'deepseek-v4-1-flash-261017', usage: { input_tokens: 4257, cache_creation_input_tokens: 0, cache_read_input_tokens: 376704, output_tokens: 321 } },
    }),
  ].join('\n') + '\n')
  expect(contextFromTranscript(path, 'claude')).toEqual({
    model: 'deepseek-v4-1-flash-261017[1m]', effort: 'high', max: 1_000_000, used: 380_961,
  })
})

test('Claude knows the 1M window for the Claude 5 family and 200K for older models', () => {
  const path = join(dir, 'claude-plain.jsonl')
  writeFileSync(path, [
    line({
      type: 'assistant', isSidechain: false, requestedModel: 'claude-opus-5-5',
      message: { model: 'claude-opus-5-5', usage: { input_tokens: 1200, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 90 } },
    }),
    line({
      type: 'assistant', isSidechain: false, requestedModel: 'claude-haiku-4-5',
      message: { model: 'claude-haiku-4-5', usage: { input_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 9 } },
    }),
  ].join('\n') + '\n')
  expect(contextFromTranscript(path, 'claude')).toEqual({
    model: 'claude-haiku-4-5', max: 200_000, used: 40,
  })
})

test('Codex reads the last turn context and token count', () => {
  const path = join(dir, 'codex.jsonl')
  const rollout = [
    line({ type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'high' } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 45_877 }, model_context_window: 258_400 } } }),
    line({ type: 'thread_settings_applied', payload: { thread_settings: { model: 'gpt-6-luna', reasoning_effort: 'high' } } }),
    line({ type: 'turn_context', payload: { model: 'gpt-6-luna-mini', effort: 'low' } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 1_234 }, model_context_window: 128_000 } } }),
  ].join('\n') + '\n'
  writeFileSync(path, rollout)
  expect(contextFromTranscript(path, 'codex')).toEqual({
    model: 'gpt-6-luna-mini', effort: 'low', max: 128_000, used: 1_234,
  })

  const compress = (Bun as unknown as { zstdCompressSync?: (data: Uint8Array) => Uint8Array }).zstdCompressSync
  if (typeof compress === 'function') {
    const zst = join(dir, 'codex.jsonl.zst')
    writeFileSync(zst, compress(Buffer.from(rollout)))
    expect(contextFromTranscript(zst, 'codex')).toEqual({
      model: 'gpt-6-luna-mini', effort: 'low', max: 128_000, used: 1_234,
    })
  }
})

test('Antigravity derives effort from the model id and sums the model step tokens', () => {
  const path = join(dir, 'antigravity.jsonl')
  writeFileSync(path, [
    line({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 1000, cache_read_tokens: 20_000, output_tokens: 50 }),
    line({ source: 'SYSTEM', type: 'CHECKPOINT' }),
    line({ source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'claude-opus-5-5-medium', input_tokens: 300, cache_read_tokens: 400, output_tokens: 7 }),
  ].join('\n') + '\n')
  expect(contextFromTranscript(path, 'antigravity')).toEqual({
    model: 'claude-opus-5-5-medium', effort: 'medium', used: 707,
  })
  expect(contextFromTranscript(path, 'agy')).toEqual({
    model: 'claude-opus-5-5-medium', effort: 'medium', used: 707,
  })
})

test('an unsupported agent or unreadable path yields nothing', () => {
  expect(contextFromTranscript(join(dir, 'claude.jsonl'), 'claude')).not.toBeNull()
  expect(contextFromTranscript(join(dir, 'missing.jsonl'), 'claude')).toBeNull()
  expect(contextFromTranscript(join(dir, 'claude.jsonl'), 'gemini')).toBeNull()
})

test('cleanup', () => {
  rmSync(dir, { recursive: true, force: true })
})
