import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Watcher } from '../src/watcher'

const HOME = mkdtempSync(join(tmpdir(), 'perch-context-home-'))
const KEY = 'P'.repeat(43)
const line = (value: unknown) => JSON.stringify(value)
const out = (w: Watcher) => (w.db.query('select json from outbox order by seq').all() as { json: string }[])
  .map((r) => JSON.parse(r.json))

test('a response publishes session context and a model switch replaces the window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-context-watch-'))
  try {
    const w = new Watcher(':memory:', { home: HOME })
    const path = join(dir, 'rollout.jsonl')
    w.sessionStart({ session_id: 'cx', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true, transcript: path })
    w.userPrompt({ session_id: 'cx', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true, transcript: path })

    writeFileSync(path, [
      line({ type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'high' } }),
      line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 1000 }, model_context_window: 258_400 } } }),
    ].join('\n') + '\n')
    await w.stop({ session_id: 'cx', cwd: '/x', text: 'done', transcript: path })
    const first = out(w).filter((m) => m.type === 'session_context').at(-1)
    expect(first?.body).toEqual({ model: 'gpt-6-luna', effort: 'high', max: 258_400, used: 1000 })

    // The same response read again does not spam the outbox.
    await w.stop({ session_id: 'cx', cwd: '/x', text: 'done', transcript: path })
    expect(out(w).filter((m) => m.type === 'session_context')).toHaveLength(1)

    // The user switches models; the next response reports the new window and effort.
    writeFileSync(path, [
      line({ type: 'turn_context', payload: { model: 'gpt-6-luna', effort: 'high' } }),
      line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 1000 }, model_context_window: 258_400 } } }),
      line({ type: 'turn_context', payload: { model: 'gpt-6-luna-mini', effort: 'low' } }),
      line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 2000 }, model_context_window: 128_000 } } }),
    ].join('\n') + '\n')
    await w.stop({ session_id: 'cx', cwd: '/x', text: 'done again', transcript: path })
    const second = out(w).filter((m) => m.type === 'session_context').at(-1)
    expect(second?.body).toEqual({ model: 'gpt-6-luna-mini', effort: 'low', max: 128_000, used: 2000 })

    // A phone that pairs now sees the latest value in its snapshot.
    w.snapshotTo(KEY)
    const start = out(w).filter((m) => m.type === 'session_start' && m.to?.includes(KEY)).at(-1)
    expect(start?.body.context).toEqual(second.body)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a Codex model switch clears usage and effort in both the rollout and persisted context', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const path = join(HOME, 'switch.jsonl')
  const s = { session_id: 'switch', cwd: '/x', keys: null, agent: 'codex', transcript: path }
  w.sessionStart(s)
  const first = [
    line({ type: 'turn_context', payload: { model: 'one', effort: 'high' } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { total_tokens: 400 }, model_context_window: 1000 } } }),
  ]
  const latest = () => out(w).filter(m => m.type === 'session_context').at(-1)?.body
  writeFileSync(path, first.join('\n') + '\n')
  w.stop({ ...s, text: 'first' })
  expect(latest()).toEqual({ model: 'one', effort: 'high', used: 400, max: 1000 })
  writeFileSync(path, [...first,
    line({ type: 'turn_context', payload: { model: 'two' } }),
    line({ type: 'token_usage_record', payload: { usage: { total_tokens: 40 } } }),
  ].join('\n') + '\n')
  w.stop({ ...s, text: 'second' })
  expect(latest()).toEqual({ model: 'two', used: 40 })
  writeFileSync(path, line({ type: 'thread_settings_applied', payload: { thread_settings: { model: 'three' } } }) + '\n')
  w.stop({ ...s, text: 'third' })
  expect(latest()).toEqual({ model: 'three' })
})

test('a Claude model switch without a known window clears the old max', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-context-claude-'))
  try {
    const w = new Watcher(':memory:', { home: HOME })
    const path = join(dir, 'session.jsonl')
    w.sessionStart({ session_id: 'cl', cwd: '/x', keys: '/tmp/k.sock', agent: 'claude', transcript: path })
    w.userPrompt({ session_id: 'cl', cwd: '/x', text: 'hello', keys: '/tmp/k.sock', agent: 'claude', transcript: path })

    const assistant = (requestedModel: string, model: string, used: number) => line({
      type: 'assistant', isSidechain: false, requestedModel, effort: 'high',
      message: { model, usage: { input_tokens: used, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } },
    })
    writeFileSync(path, assistant('deepseek-v4-1-flash-261017[1m]', 'deepseek-v4-1-flash-261017', 5000) + '\n')
    await w.stop({ session_id: 'cl', cwd: '/x', text: 'done', keys: '/tmp/k.sock', transcript: path })
    expect(out(w).filter((m) => m.type === 'session_context').at(-1)?.body).toMatchObject({ max: 1_000_000, used: 5000 })

    writeFileSync(path, assistant('claude-opus-5-5', 'claude-opus-5-5', 7000) + '\n')
    await w.stop({ session_id: 'cl', cwd: '/x', text: 'done again', keys: '/tmp/k.sock', transcript: path })
    const switched = out(w).filter((m) => m.type === 'session_context').at(-1)
    expect(switched?.body).toMatchObject({ model: 'claude-opus-5-5', used: 7000 })
    expect(switched?.body).not.toHaveProperty('max')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
