import { test, expect, spyOn } from 'bun:test'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Watcher, discoverCommands, processStartTime, readTexts, retryDelay, serve, toDecision, toolSummary, taskNote, transcriptTook, matchTmuxTarget, type Msg } from '../src/watcher'
import { antigravityAdapter, codexAdapter, resetCodexQueueCache } from '../src/adapters'
import {
  antigravityConfigPath, antigravitySidecarDir, antigravitySidecarSocket, installAntigravitySidecar,
} from '../src/antigravity-sidecar'
import { Keys, fingerprint } from '../src/e2e'
import { VERSION, PROTOCOL } from '../src/version'

const msg = (type: string, body: any, session_id = 's1', id = crypto.randomUUID()): Msg => ({ id, type, session_id, body, ts: '' })
const out = (w: Watcher) => (w.db.query('select json from outbox order by seq').all() as { json: string }[]).map((r) => JSON.parse(r.json))
const settle = () => Bun.sleep(10)
const waitFor = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await Bun.sleep(10)
  return cond()
}
// keep the developer's own ~/.claude out of the fixtures
const HOME = mkdtempSync(join(tmpdir(), 'perch-home-'))

// a watcher with one session whose terminal records every keystroke
const typing = ({ away = true } = {}) => {
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  w.keyDelay = 0
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock' })
  if (away) w.receive(msg('presence', { away: true }, null as any))
  return { w, sent }
}
const PASTE = (t: string) => `\x1b[200~${t}\x1b[201~`
// An agent app's own model request (the ChatGPT app's suggested next message), not a user message.
const SUGGESTION = 'This is an app-generated request for a suggested next user message. The user did not write this message.'
// Phone keys for echo gating; only their names matter here.
const KEY_A = 'A'.repeat(43), KEY_B = 'B'.repeat(43), KEY_C = 'C'.repeat(43)
const setPhones = (w: Watcher, phones: { name: string; pubkey: string; phone_echo?: number | boolean }[]) =>
  w.set('phones', JSON.stringify(phones))

test('version and protocol are reported locally and in sync', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  expect(w.status()).toMatchObject({ version: VERSION, protocol: PROTOCOL })
  w.machine = 'test-machine'
  const sock = join(mkdtempSync(join(tmpdir(), 'perch-sock-')), 'watcher.sock')
  const server = serve(w, sock)
  try {
    const res = await fetch('http://perch/version', { unix: sock })
    expect(await res.json()).toMatchObject({
      name: 'perch', version: VERSION, protocol: PROTOCOL, channel: expect.any(String), machine: 'test-machine',
    })
  } finally { server.stop(true) }
})

// A fake launcher composer socket for draft-transfer tests. It records every operation, never
// touches a real terminal, and lives in a disposable temp home.
const draftSetup = async (opts: {
  prepare?: Record<string, unknown>
  transfer?: Record<string, unknown>
} = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-draft-'))
  const keys = join(dir, 'k.sock')
  const composer = join(dir, 'k.composer.sock')
  const calls: any[][] = []
  const server = Bun.serve({
    unix: composer,
    fetch: async (req) => {
      const path = new URL(req.url).pathname
      if (req.method === 'POST' && path === '/draft/prepare') {
        const body = await req.json()
        calls.push(['prepare', body])
        return Response.json(opts.prepare ?? {
          perch_composer: 1, ok: true, status: 'ready', token: 'tok', revision: 1, layout: 'claude-2.x',
        })
      }
      if (req.method === 'POST' && path === '/draft/transfer') {
        const body = await req.json()
        calls.push(['transfer', body])
        return Response.json(opts.transfer ?? { perch_composer: 1, ok: true, status: 'applied', revision: 2 })
      }
      if (req.method === 'GET' && path === '/composer') {
        return Response.json({ perch_composer: 1, state: 'draft', revision: 2, protected: true })
      }
      return Response.json({}, { status: 404 })
    },
  })
  const w = new Watcher(':memory:', { home: HOME })
  w.keyDelay = 0
  w.keys = async (_sock, data) => { calls.push(['keys', data]); return true }
  w.sessionStart({ session_id: 's1', cwd: '/x', keys, agent: 'claude' })
  setPhones(w, [{ name: 'p', pubkey: KEY_A }])
  w.receive(msg('presence', { away: true }, null as any))
  return { w, server, calls, composer }
}

const draftResult = (w: Watcher) => out(w).find((m) => m.type === 'draft_result')
const liveDraftResults = (w: Watcher) => (w.db.query('select json from outbox order by seq').all() as { json: string }[])
  .map((r) => w.outboxMessage(r.json))
  .filter((m) => m.type === 'draft_result')

test('draft prepare returns a token only to the requesting phone and never persists it', async () => {
  const { w, server } = await draftSetup()
  try {
    const requestId = crypto.randomUUID()
    w.receive(msg('draft_write', {
      action: 'prepare', request_id: requestId, expires_at: Date.now() + 10_000,
    }), KEY_A)
    expect(await waitFor(() => !!draftResult(w))).toBe(true)
    const stored = draftResult(w)!
    expect(stored.to).toEqual([KEY_A])
    // The durable row carries a receipt, not the live token.
    expect(stored.body).toEqual({ receipt: 'draft_result' })
    const live = w.outboxMessage(JSON.stringify(stored))
    expect(live.body).toMatchObject({ ref: requestId, status: 'ready', token: 'tok' })
  } finally { server.stop(true) }
})

test('draft transfer pastes nothing itself, protects the input and reports applied', async () => {
  const { w, server, calls } = await draftSetup()
  try {
    const expires = Date.now() + 10_000
    w.receive(msg('draft_write', { action: 'prepare', request_id: 'p1', expires_at: expires }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'ready'))).toBe(true)
    w.receive(msg('draft_write', {
      action: 'transfer', request_id: 't1', token: 'tok',
      text: 'Phone draft 你好', expires_at: expires,
    }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'applied'))).toBe(true)
    expect(calls.filter((c) => c[0] === 'transfer')).toEqual([
      ['transfer', { token: 'tok', text: 'Phone draft 你好', request_id: 't1', expires_at: expires }],
    ])
    expect(calls.some((c) => c[0] === 'keys')).toBe(false)
    expect(w.canType('s1')).toBe(false) // protected until the launcher observes an empty input
  } finally { server.stop(true) }
})

test('an expired duplicate keeps the applied receipt instead of overwriting it', async () => {
  const { w, server } = await draftSetup()
  try {
    const expires = Date.now() + 10_000
    w.receive(msg('draft_write', { action: 'prepare', request_id: 'p1', expires_at: expires }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'ready'))).toBe(true)
    w.receive(msg('draft_write', {
      action: 'transfer', request_id: 't1', token: 'tok', text: 'Phone draft', expires_at: expires,
    }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'applied'))).toBe(true)
    const before = liveDraftResults(w).filter((m: any) => m.body?.ref === 't1').length
    // A delayed replay after the deadline must return the known outcome, not `expired`.
    w.receive(msg('draft_write', {
      action: 'transfer', request_id: 't1', token: 'tok', text: 'Phone draft', expires_at: Date.now() - 60_000,
    }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).filter((m: any) => m.body?.ref === 't1').length > before)).toBe(true)
    const replay = liveDraftResults(w).filter((m: any) => m.body?.ref === 't1').at(-1) as any
    expect(replay.body.status).toBe('applied')
    const receipt = w.db.query('select status from draft_receipts where request_id = ?').get('t1') as { status: string }
    expect(receipt.status).toBe('applied')
  } finally { server.stop(true) }
})

test('a watcher restart re-adopts the launcher protection', async () => {
  const { w, server } = await draftSetup()
  try {
    // The launcher keeps its guard across a watcher restart; only this process's map is lost.
    w.protectedSessions.clear()
    await w.adoptLauncherProtection()
    expect(w.canType('s1')).toBe(false)
  } finally { server.stop(true) }
})

test('a duplicate transfer request returns the known outcome without writing twice', async () => {
  const { w, server, calls } = await draftSetup()
  try {
    const expires = Date.now() + 10_000
    w.receive(msg('draft_write', { action: 'prepare', request_id: 'p1', expires_at: expires }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'ready'))).toBe(true)
    const transfer = {
      action: 'transfer', request_id: 't1', token: 'tok', text: 'hello', expires_at: expires,
    }
    w.receive(msg('draft_write', transfer), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'applied'))).toBe(true)
    w.receive(msg('draft_write', transfer), KEY_A)
    await settle()
    expect(calls.filter((c) => c[0] === 'transfer')).toHaveLength(1)
  } finally { server.stop(true) }
})

test('an uncertain transfer keeps protection and is never retried', async () => {
  const { w, server, calls } = await draftSetup({
    transfer: { perch_composer: 1, ok: false, status: 'uncertain', reason: 'no exact readback' },
  })
  try {
    const expires = Date.now() + 10_000
    w.receive(msg('draft_write', { action: 'prepare', request_id: 'p1', expires_at: expires }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'ready'))).toBe(true)
    w.receive(msg('draft_write', {
      action: 'transfer', request_id: 't1', token: 'tok', text: 'hello', expires_at: expires,
    }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'uncertain'))).toBe(true)
    await settle()
    expect(calls.filter((c) => c[0] === 'transfer')).toHaveLength(1)
    expect(w.canType('s1')).toBe(false)
  } finally { server.stop(true) }
})

test('a protected draft refuses terminal menus and raw menu keys', async () => {
  const { w, server } = await draftSetup()
  try {
    const expires = Date.now() + 10_000
    w.receive(msg('draft_write', { action: 'prepare', request_id: 'p1', expires_at: expires }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'ready'))).toBe(true)
    w.receive(msg('draft_write', {
      action: 'transfer', request_id: 't1', token: 'tok', text: 'hello', expires_at: expires,
    }), KEY_A)
    expect(await waitFor(() => liveDraftResults(w).some((m: any) => m.body?.status === 'applied'))).toBe(true)
    w.receive(msg('terminal', { action: 'open' }), KEY_A)
    w.receive(msg('keys', { keys: ['enter'] }), KEY_A)
    expect(await waitFor(() => out(w).filter((m) =>
      m.type === 'terminal_screen' && typeof m.body?.error === 'string').length >= 2)).toBe(true)
  } finally { server.stop(true) }
})

test('detached/phone-started sessions and expired deadlines never reach the composer', async () => {
  const { w, server, calls } = await draftSetup()
  try {
    w.db.run('update sessions set phone_owned = 1 where id = ?', ['s1'])
    w.receive(msg('draft_write', {
      action: 'prepare', request_id: 'p1', expires_at: Date.now() + 10_000,
    }), KEY_A)
    expect(await waitFor(() => draftResult(w)?.body?.status === 'unavailable')).toBe(true)
    w.receive(msg('draft_write', {
      action: 'prepare', request_id: 'p2', expires_at: Date.now() - 1_000,
    }), KEY_A)
    expect(await waitFor(() => out(w).filter((m) => m.type === 'draft_result').length >= 2)).toBe(true)
    expect(calls).toEqual([])
  } finally { server.stop(true) }
})

// A live launcher composer whose reported state the test controls.
const composerSetup = (initial: 'empty' | 'draft' | 'unknown' = 'empty', initialText = '') => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-composer-'))
  const keys = join(dir, 'k.sock')
  const composer = join(dir, 'k.composer.sock')
  let state: string = initial
  let text = initialText
  const clears: { expect?: string }[] = []
  const server = Bun.serve({
    unix: composer,
    fetch: async (req) => {
      const path = new URL(req.url).pathname
      if (req.method === 'POST' && path === '/composer/clear') {
        const body = (await req.json().catch(() => ({}))) as { expect?: string }
        clears.push(body)
        if (state === 'draft' && body?.expect === text) {
          state = 'empty'
          text = ''
          return Response.json({ perch_composer: 1, ok: true, cleared: true })
        }
        return Response.json({ perch_composer: 1, ok: false, status: 'conflict' }, { status: 409 })
      }
      if (path === '/composer') {
        return Response.json({ perch_composer: 1, state, revision: 1, protected: false })
      }
      return Response.json({}, { status: 404 })
    },
  })
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  w.keyDelay = 0
  w.flushRetryMs = 20
  w.commandBusyWaitMs = 100
  w.composerSettleMs = 50
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 's1', cwd: '/x', keys, agent: 'claude' })
  w.receive(msg('presence', { away: true }, null as any))
  return {
    w, sent, server, clears,
    set: (next: string, draft = '') => { state = next; text = draft },
  }
}

test('a queued prompt waits while the composer still shows text', async () => {
  const { w, sent, server, set } = composerSetup('draft')
  try {
    w.receive(msg('prompt', { text: 'Hi' }))
    await Bun.sleep(80)
    expect(sent).toEqual([]) // never pasted into a draft the CLI is showing
    const held = (w.db.query("select state from inbox where session_id = 's1'").get() as { state: string }).state
    expect(['queued', 'typing']).toContain(held)
    set('empty')
    expect(await waitFor(() => sent.includes('\r'))).toBe(true)
    expect(sent).toEqual([PASTE('Hi'), '\r'])
    expect(await waitFor(() => out(w).some((m) => m.type === 'delivered'))).toBe(true)
  } finally { server.stop(true) }
})

test('a phone command is refused while the composer still shows text', async () => {
  const { w, sent, server } = composerSetup('draft')
  try {
    w.receive(msg('command', { text: '/compact' }))
    expect(await waitFor(() => out(w).some((m) => m.type === 'command_result'))).toBe(true)
    const result = out(w).find((m) => m.type === 'command_result')!
    expect(result.body).toMatchObject({ ok: false, error: 'The laptop input is not empty.' })
    expect(sent).toEqual([])
  } finally { server.stop(true) }
})

test('a phone command and a queued prompt never interleave their keystrokes', async () => {
  const { w, sent, server } = composerSetup('empty')
  try {
    w.receive(msg('command', { text: '/compact' }))
    w.receive(msg('prompt', { text: 'Hi' }))
    expect(await waitFor(() => sent.length === 4)).toBe(true)
    expect(sent).toEqual(['/compact', '\r', PASTE('Hi'), '\r'])
  } finally { server.stop(true) }
})

test('a prompt Esc returned to the composer is replaced, not appended to', async () => {
  const { w, sent, server, clears, set } = composerSetup('empty')
  try {
    w.receive(msg('prompt', { text: 'fix the tests' }))
    expect(await waitFor(() => sent.length === 2)).toBe(true)
    // Esc before any tool call: Claude Code puts the delivered prompt back into the composer.
    set('draft', 'fix the tests')
    w.receive(msg('prompt', { text: 'actually, do Y' }))
    expect(await waitFor(() => sent.length === 4)).toBe(true)
    expect(clears).toEqual([{ expect: 'fix the tests' }])
    expect(sent).toEqual([PASTE('fix the tests'), '\r', PASTE('actually, do Y'), '\r'])
  } finally { server.stop(true) }
})

test('a command Esc returned to the composer is replaced by the next prompt', async () => {
  const { w, sent, server, clears, set } = composerSetup('empty')
  try {
    w.receive(msg('command', { text: '/compact' }))
    expect(await waitFor(() => sent.length === 2)).toBe(true)
    set('draft', '/compact') // Esc left the running command's text in the composer
    w.receive(msg('prompt', { text: 'Hello' }))
    expect(await waitFor(() => sent.length === 4)).toBe(true)
    expect(clears).toEqual([{ expect: '/compact' }])
    expect(sent).toEqual(['/compact', '\r', PASTE('Hello'), '\r'])
  } finally { server.stop(true) }
})

test('a prompt edited after Esc is left alone and the next message waits', async () => {
  const { w, sent, server, clears, set } = composerSetup('empty')
  try {
    w.receive(msg('prompt', { text: 'fix the tests' }))
    expect(await waitFor(() => sent.length === 2)).toBe(true)
    set('draft', 'fix the tests, but keep the API') // edited at the laptop after the Esc
    w.receive(msg('prompt', { text: 'next' }))
    await Bun.sleep(120)
    expect(clears.length).toBeGreaterThan(0)
    expect(clears.every((c) => c.expect === 'fix the tests')).toBe(true) // tried, refused
    expect(sent).toEqual([PASTE('fix the tests'), '\r']) // nothing typed over the draft
  } finally { server.stop(true) }
})

test('update progress is a transient, machine-scoped outbox message', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.machine = 'test-machine'
  w.emitUpdateProgress('pulling', 15.6)
  const message = out(w).find((m) => m.type === 'update_progress')
  expect(message?.body).toEqual({ machine: 'test-machine', phase: 'pulling', percent: 16 })
  expect(message?.session_id ?? null).toBeNull()
})

test('failed syncs back off exponentially and cap out at a minute', () => {
  expect(retryDelay(1, () => 0)).toBe(1_000) // 2s base, half-jittered
  expect(retryDelay(1, () => 1)).toBe(2_000)
  expect(retryDelay(2, () => 0)).toBe(2_000)
  expect(retryDelay(3, () => 0)).toBe(4_000)
  expect(retryDelay(50, () => 1)).toBe(60_000) // a dead relay is retried once a minute, not hammered
  for (let n = 1; n <= 50; n++) {
    const delay = retryDelay(n, () => 0.5)
    expect(delay).toBeGreaterThanOrEqual(1_000)
    expect(delay).toBeLessThanOrEqual(60_000)
  }
})

test('away: a phone message is pasted into the terminal and submitted', async () => {
  const { w, sent } = typing()
  w.receive(msg('prompt', { text: 'line one\nline two' }))
  await settle()
  expect(sent).toEqual([PASTE('line one\nline two'), '\r'])
  expect(out(w).map((m) => m.type)).toContain('delivered')
})

test('home: messages wait, then go out one by one in order when switched to away', async () => {
  const { w, sent } = typing({ away: false })
  const one = msg('prompt', { text: 'one' })
  const two = msg('prompt', { text: 'two' })
  w.receive(one)
  w.receive(two)
  await settle()
  expect(sent).toEqual([])
  w.receive(msg('presence', { away: true }, null as any))
  await settle()
  // Two phone messages are two prompts, never one combined paste.
  expect(sent).toEqual([PASTE('one'), '\r', PASTE('two'), '\r'])
  expect(deliveredIds(w).sort()).toEqual([one.id, two.id].sort())
})

// A terminal that records into a real transcript file like Claude Code: [take] decides, per Enter,
// whether the typed text lands (as a queued message when [busy]).
const recording = (take: (enter: number) => boolean, busy = false) => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tx-'))
  const transcript = join(dir, 's1.jsonl')
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [] } }) + '\n')
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  let pasted = ''
  let enters = 0
  w.keyDelay = 0
  w.acceptWait = 100
  w.keys = async (_sock, data) => {
    sent.push(data)
    if (data.startsWith('\x1b[200~')) pasted = data.slice(6, -6)
    if (data === '\r' && take(++enters)) {
      const line = busy
        ? { type: 'queue-operation', operation: 'enqueue', content: pasted }
        : { type: 'user', message: { role: 'user', content: pasted } }
      appendFileSync(transcript, JSON.stringify(line) + '\n')
    }
    return true
  }
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript })
  w.receive(msg('presence', { away: true }, null as any))
  return { w, sent }
}

test('delivered means Claude Code took it: idle prompt or mid-turn queue entry', async () => {
  for (const busy of [false, true]) {
    const { w, sent } = recording(() => true, busy)
    w.receive(msg('prompt', { text: 'check  the\nlogs' }))
    await Bun.sleep(50)
    expect(sent.filter((k) => k === '\r')).toHaveLength(1)
    expect(out(w).map((m) => m.type)).toContain('delivered')
  }
})

test('a Claude Code bash-in-prompt (! command) is delivered via its bash-input transcript entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-bash-input-'))
  const transcript = join(dir, 's1.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  let pasted = ''
  w.keyDelay = 0
  w.acceptWait = 100
  w.keys = async (_sock, data) => {
    sent.push(data)
    if (data.startsWith('\x1b[200~')) pasted = data.slice(6, -6)
    if (data === '\r') {
      // Claude Code strips the leading ! and wraps the shell command in a bash-input block.
      const command = pasted.replace(/^!\s*/, '')
      appendFileSync(transcript, JSON.stringify({
        type: 'user',
        message: { role: 'user', content: `<bash-input>${command}</bash-input>` },
      }) + '\n')
    }
    return true
  }
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript })
  w.receive(msg('presence', { away: true }, null as any))
  w.receive(msg('prompt', { text: '! git status' }))
  await Bun.sleep(50)
  const types = out(w).map((m) => m.type)
  expect(types).toContain('delivered')
  expect(types).not.toContain('delivery_failed')
  expect(sent.filter((k) => k === '\r')).toHaveLength(1)
})

test('transcript helpers understand Codex rollout records', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'perch-codex-rollout-')), 'rollout.jsonl')
  writeFileSync(path,
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'fix the tests' } }) + '\n' +
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working on it.' }] } }) + '\n')
  expect(transcriptTook(path, 0, 'fix the tests')).toBe(true)
  expect(readTexts(path, 0).texts).toEqual(['Working on it.'])

  // Codex shell mode (`!cmd`) is a response_item with a tagged user_shell_command block.
  const shell = join(mkdtempSync(join(tmpdir(), 'perch-codex-shell-')), 'rollout.jsonl')
  writeFileSync(shell, JSON.stringify({
    type: 'response_item',
    payload: {
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: '<user_shell_command>\n<command>\ngit status\n</command>\n<result>clean</result>\n</user_shell_command>',
      }],
    },
  }) + '\n')
  expect(transcriptTook(shell, 0, '! git status')).toBe(true)

  const antigravity = join(mkdtempSync(join(tmpdir(), 'perch-agy-rollout-')), 'transcript.jsonl')
  writeFileSync(antigravity, JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'First.', tool_calls: [],
  }) + '\n')
  expect(readTexts(antigravity, 0).texts).toEqual(['First.'])
})

test('transcriptTook strips any adapter-declared inline-shell prefix', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'perch-shell-prefix-')), 's1.jsonl')
  writeFileSync(path, JSON.stringify({
    type: 'user',
    message: { role: 'user', content: '<bash-input>git status</bash-input>' },
  }) + '\n')
  expect(transcriptTook(path, 0, '/run git status', ['!', '/run'])).toBe(true)
  expect(transcriptTook(path, 0, '! git status')).toBe(true)
  expect(transcriptTook(path, 0, '$ git status', ['$'])).toBe(true)
})

test('Codex inline-shell commands are delivered on successful typing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-codex-shell-'))
  const transcript = join(dir, 's1.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  let pasted = ''
  w.keyDelay = 0
  w.acceptWait = 100
  w.keys = async (_sock, data) => {
    sent.push(data)
    if (data.startsWith('\x1b[200~')) pasted = data.slice(6, -6)
    if (data === '\r') {
      appendFileSync(transcript, JSON.stringify({
        type: 'user',
        message: { role: 'user', content: pasted },
      }) + '\n')
    }
    return true
  }
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript, agent: 'codex' })
  w.receive(msg('presence', { away: true }, null as any))
  w.receive(msg('prompt', { text: '! git status' }))
  await Bun.sleep(50)
  const types = out(w).map((m) => m.type)
  expect(types).toContain('delivered')
  expect(types).not.toContain('delivery_failed')
  expect(sent.filter((k) => k === '\r')).toHaveLength(1)
  expect(w.typed).toHaveLength(0)
})

test('reconcile only uses a long backstop for desktop sessions', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'antigravity', agent_desktop: true })
  w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'antigravity', agent_desktop: true })
  w.db.run(`update sessions set updated = ? where id = 'desk'`, [new Date(Date.now() - w.desktopCleanupMs - 60_000).toISOString()])
  w.reconcile()
  expect(out(w).map((m) => m.type)).toContain('session_end')
  expect(out(w).find((m) => m.type === 'session_end')?.body.reason).toBe('stale_cleanup')
})

test('agy replies are read from the transcript written after Stop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-agy-reply-'))
  const transcript = join(dir, 'transcript_full.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  w.lateReadDelay = 100
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript, agent: 'agy' })
  await w.stop({ session_id: 's1', cwd: '/x', text: '', keys: '/tmp/k.sock', transcript })
  expect(out(w).filter((m) => m.type === 'agent_reply')).toHaveLength(0)

  appendFileSync(transcript, JSON.stringify({
    source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Done with the task.',
  }) + '\n')
  expect(await waitFor(() => out(w).some((m) => m.type === 'agent_reply'))).toBe(true)
  const reply = out(w).find((m) => m.type === 'agent_reply')
  expect(reply?.body.text).toBe('Done with the task.')
  expect(reply?.body.partial).toBe(false)
})

test('Antigravity Stop reads the final reply already in the transcript', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-antigravity-reply-'))
  const transcript = join(dir, 'transcript.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: null, transcript, agent: 'antigravity', agent_desktop: true })
  appendFileSync(transcript, JSON.stringify({
    source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Here is the answer.', tool_calls: [],
  }) + '\n')
  await w.stop({ session_id: 's1', cwd: '/x', text: '', keys: null, transcript })
  const reply = out(w).find((m) => m.type === 'agent_reply')
  expect(reply?.body.text).toBe('Here is the answer.')
  expect(reply?.body.partial).toBe(false)
})

test('agy prompts are delivered when the prompt hook confirms them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-agy-'))
  const transcript = join(dir, 'transcript.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  w.keyDelay = 0
  w.acceptWait = 300
  w.keys = async () => true
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript, agent: 'agy' })
  w.receive(msg('presence', { away: true }, null as any))
  w.receive(msg('prompt', { text: 'hello agy' }))
  expect(await waitFor(() => w.typed.some((t) => t.text === 'hello agy'))).toBe(true)
  w.userPrompt({ session_id: 's1', cwd: '/x', text: '<USER_REQUEST>hello agy</USER_REQUEST>', keys: '/tmp/k.sock' })
  expect(await waitFor(() => out(w).some((m) => m.type === 'delivered'))).toBe(true)
  expect(out(w).map((m) => m.type)).not.toContain('delivery_failed')
})

test('agy prompts fail visibly when neither the transcript nor hook confirms them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-agy-'))
  const transcript = join(dir, 'transcript.jsonl')
  writeFileSync(transcript, '')
  const w = new Watcher(':memory:', { home: HOME })
  w.keyDelay = 0
  w.acceptWait = 100
  w.keys = async () => true
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript, agent: 'agy' })
  w.receive(msg('presence', { away: true }, null as any))
  w.receive(msg('prompt', { text: 'hello agy' }))
  expect(await waitFor(() => out(w).some((m) => m.type === 'delivery_failed'))).toBe(true)
  expect(out(w).map((m) => m.type)).not.toContain('delivered')
})

test('desktop sessions appear in snapshots and honor an explicit end', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true })
  setPhones(w, [{ name: 'iPhone', pubkey: KEY_A, e2e: 2, phone_echo: 1 }])
  w.snapshotTo(KEY_A)
  const started = out(w).find((m) => m.type === 'session_start' && m.session_id === 'desk')
  expect(started?.body.agent_desktop).toBe(true)
  expect(w.endFromHook({ session_id: 'desk', reason: 'other', keys: null })).toBe(true)
  expect(out(w).map((m) => m.type)).toContain('session_end')
})

test('an idle desktop SessionEnd is ignored while the app process is alive', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({
    session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true,
    anchor: { pid: 4242, started: 'start' },
  })
  w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true })
  w.anchorAlive = () => true
  w.anchorApp = () => '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
  // The app evicted the idle thread's runtime, but it can still resume the conversation.
  expect(w.endFromHook({ session_id: 'desk', reason: 'other', keys: null })).toBe(false)
  expect(out(w).map((m) => m.type)).not.toContain('session_end')
  expect((w.db.query('select ended from sessions where id = ?').get('desk') as { ended: number }).ended).toBe(0)
})

test('a desktop end hook anchors a row that never captured one', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true })
  w.anchorAlive = () => true
  w.anchorApp = () => '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
  expect(w.endFromHook({
    session_id: 'desk', reason: 'other', keys: null,
    anchor: { pid: 4242, started: 'Sun Dec 20 01:00:00 2026' },
  })).toBe(false)
  const row = w.db.query('select ended, anchor_pid from sessions where id = ?').get('desk') as
    { ended: number; anchor_pid: number | null }
  expect(row.ended).toBe(0)
  expect(row.anchor_pid).toBe(4242)
  expect(out(w).map((m) => m.type)).not.toContain('session_end')
})

test('a desktop SessionEnd still ends when the anchor is not the app or is gone', () => {
  const elsewhere = new Watcher(':memory:', { home: HOME })
  elsewhere.sessionStart({
    session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true,
    anchor: { pid: 7, started: 'start' },
  })
  elsewhere.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true })
  // A keyless CLI run's anchor is its own process or terminal, never the desktop app.
  elsewhere.anchorAlive = () => true
  elsewhere.anchorApp = () => '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
  expect(elsewhere.endFromHook({ session_id: 'desk', reason: 'other', keys: null })).toBe(true)
  expect(out(elsewhere).map((m) => m.type)).toContain('session_end')

  const quit = new Watcher(':memory:', { home: HOME })
  quit.sessionStart({
    session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true,
    anchor: { pid: 7, started: 'start' },
  })
  quit.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'codex', agent_desktop: true })
  // The app quit: its process is gone even though the stored executable was the app.
  quit.anchorAlive = () => false
  quit.anchorApp = () => '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
  expect(quit.endFromHook({ session_id: 'desk', reason: 'other', keys: null })).toBe(true)
  expect(out(quit).map((m) => m.type)).toContain('session_end')
})

test('a desktop prompt refreshes a stale app anchor and revives an ended chat', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({
    session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true,
    anchor: { pid: 1, started: 'old' },
  })
  w.announce('desk')
  w.anchorAlive = (pid, started) => pid === 4242 && started === 'new'
  w.anchorApp = () => '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
  // The app relaunched without SessionStart; the prompt hook carries the current app process.
  w.end('desk', 'app_gone')
  w.userPrompt({
    session_id: 'desk', cwd: '/x', text: 'continue', keys: null, agent: 'codex', agent_desktop: true,
    anchor: { pid: 4242, started: 'new' },
  })
  const row = w.db.query('select ended, anchor_pid, anchor_started from sessions where id = ?').get('desk') as
    { ended: number; anchor_pid: number | null; anchor_started: string | null }
  expect(row.ended).toBe(0)
  expect(row.anchor_pid).toBe(4242)
  expect(row.anchor_started).toBe('new')
})

test('an app-generated suggestion request never creates or announces a session', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 'sug', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.userPrompt({ session_id: 'sug', cwd: '/x', text: SUGGESTION, keys: null, agent: 'codex', agent_desktop: true })
  expect(out(w).map((m) => m.type)).not.toContain('session_start')
  expect(out(w).map((m) => m.type)).not.toContain('user_prompt')

  // The model's answer to that request is the suggestion JSON; it must not become a reply.
  await w.stop({ session_id: 'sug', cwd: '/x', text: '{"suggestion":"next"}', keys: null })
  expect(out(w).map((m) => m.type)).not.toContain('agent_reply')

  w.endFromHook({ session_id: 'sug', reason: 'other', keys: null })
  expect(out(w).map((m) => m.type)).not.toContain('session_end')
})

test('a resumed suggestion thread cannot announce itself through usage metadata', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const transcript = join(HOME, 'suggestion.jsonl')
  const s = { session_id: 'generated', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true, transcript }
  writeFileSync(transcript, '')
  w.sessionStart(s)
  w.userPrompt({ ...s, text: SUGGESTION })
  writeFileSync(transcript, JSON.stringify({ type: 'turn_context', payload: { model: 'example' } }) + '\n')
  w.stop({ ...s, text: '{"suggestion":null}' })
  w.sessionStart(s)
  expect(out(w).filter(m => m.session_id === s.session_id)).toEqual([])
  w.userPrompt({ ...s, text: 'real prompt' })
  expect(out(w).find(m => m.type === 'session_start').body.context).toEqual({ model: 'example' })
})

// A stand-in for the Codex CLI's `queue` subcommand: answers the support probe and records calls.
const fakeCodex = (dir: string, { fail = false } = {}) => {
  const bin = join(dir, 'codex')
  const log = join(dir, 'queue.log')
  writeFileSync(bin, [
    `#!${process.execPath}`,
    `import { appendFileSync } from 'node:fs'`,
    `const a = process.argv.slice(2)`,
    `if (a[0] === 'queue' && a[1] === '--help') { console.log('Usage: codex queue --thread <THREAD> --message <TEXT>'); process.exit(0) }`,
    ...(fail ? [`console.error('Error: thread is not loaded')`, `process.exit(1)`] : [
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n')`,
    ]),
  ].join('\n') + '\n')
  chmodSync(bin, 0o755)
  return { bin, log }
}

const withCodexBin = async <T>(bin: string, run: () => Promise<T>): Promise<T> => {
  const previous = process.env.PERCH_CODEX_BIN
  process.env.PERCH_CODEX_BIN = bin
  resetCodexQueueCache()
  try { return await run() } finally {
    if (previous === undefined) delete process.env.PERCH_CODEX_BIN
    else process.env.PERCH_CODEX_BIN = previous
    resetCodexQueueCache()
  }
}

test('desktop prompts are queued through the adapter in order, never typed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-queue-'))
  const { bin, log } = fakeCodex(dir)
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  try {
    await withCodexBin(bin, async () => {
      w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
      w.userPrompt({
        session_id: 'cx-desk', cwd: '/work', text: 'existing chat', keys: null,
        agent: 'codex', agent_desktop: true,
      })
      w.receive(msg('prompt', { text: 'one' }, 'cx-desk'))
      w.receive(msg('prompt', { text: 'two\nlines' }, 'cx-desk'))
      await settle()
      expect(existsSync(log)).toBe(false) // Home: the queue waits
      w.receive(msg('presence', { away: true }, null as any))
      expect(await waitFor(() =>
        out(w).filter((m) => m.type === 'delivered').flatMap((m) => m.body.ids).length === 2,
      )).toBe(true)
      const calls = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      expect(calls).toEqual([
        ['queue', '--thread=cx-desk', '--message=one'],
        ['queue', '--thread=cx-desk', '--message=two\nlines'],
      ])
      const deliveredIds = out(w).filter((m) => m.type === 'delivered').flatMap((m) => m.body.ids)
      expect(deliveredIds).toHaveLength(2) // one acknowledgment per submitted message
      // A second flush (a hook firing again, a phone retry) must not queue anything twice.
      await w.flush('cx-desk')
      expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(2)
      expect(out(w).map((m) => m.type)).not.toContain('delivery_failed')
    })
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop prompts wait while an approval is open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-approval-'))
  const { bin, log } = fakeCodex(dir)
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  try {
    await withCodexBin(bin, async () => {
      w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
      w.userPrompt({
        session_id: 'cx-desk', cwd: '/work', text: 'hello', keys: null, agent: 'codex', agent_desktop: true,
      })
      w.away = true
      w.db.run(
        'insert into pending_perms (id, session_id, tool, input, created, last_poll) values (?, ?, ?, ?, ?, ?)',
        ['perm-1', 'cx-desk', 'Bash', '{}', Date.now(), Date.now()],
      )
      w.receive(msg('prompt', { text: 'after approval' }, 'cx-desk'))
      await settle()
      expect(existsSync(log)).toBe(false)

      w.db.run('update pending_perms set decision = ? where id = ?', ['{"behavior":"allow"}', 'perm-1'])
      await w.flush('cx-desk')
      expect(await waitFor(() => out(w).some((m) => m.type === 'delivered'))).toBe(true)
      expect(JSON.parse(readFileSync(log, 'utf8').trim()))
        .toEqual(['queue', '--thread=cx-desk', '--message=after approval'])
    })
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop sessions advertise whether phone prompts can be delivered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-capability-'))
  const { bin } = fakeCodex(dir)
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  try {
    await withCodexBin(bin, async () => {
      w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
      w.userPrompt({
        session_id: 'cx-desk', cwd: '/work', text: 'hello', keys: null,
        agent: 'codex', agent_desktop: true,
      })
      w.sessionStart({ session_id: 'ag-desk', cwd: '/work', keys: null, agent: 'antigravity', agent_desktop: true })
      w.userPrompt({
        session_id: 'ag-desk', cwd: '/work', text: 'hello', keys: null,
        agent: 'antigravity', agent_desktop: true,
      })
      w.sessionStart({ session_id: 'cli', cwd: '/work', keys: '/tmp/k.sock', agent: 'claude' })
      const starts = out(w).filter((m) => m.type === 'session_start')
      expect(starts.find((m) => m.session_id === 'cx-desk')?.body.can_receive_prompts).toBe(true)
      // No sidecar in this throwaway home: Antigravity chats stay read-only until install.
      expect(starts.find((m) => m.session_id === 'ag-desk')?.body.can_receive_prompts).toBe(false)
      expect(starts.find((m) => m.session_id === 'cli')?.body.can_receive_prompts).toBe(true)
    })
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a capability change re-advertises an already-announced desktop session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-refresh-'))
  const { bin } = fakeCodex(dir)
  const previous = process.env.PERCH_CODEX_BIN
  process.env.PERCH_CODEX_BIN = join(dir, 'missing-codex')
  resetCodexQueueCache()
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  const starts = () => out(w).filter((m) => m.type === 'session_start')
  try {
    w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
    w.userPrompt({
      session_id: 'cx-desk', cwd: '/work', text: 'hello', keys: null, agent: 'codex', agent_desktop: true,
    })
    expect(starts()).toHaveLength(1)
    expect(starts()[0].body.can_receive_prompts).toBe(false)

    process.env.PERCH_CODEX_BIN = bin
    resetCodexQueueCache()
    w.refreshCapabilities()
    expect(starts()).toHaveLength(2)
    expect(starts()[1].body.can_receive_prompts).toBe(true)

    // Nothing changed: a later pass must not keep re-sending session_start.
    w.refreshCapabilities()
    expect(starts()).toHaveLength(2)
  } finally {
    if (previous === undefined) delete process.env.PERCH_CODEX_BIN
    else process.env.PERCH_CODEX_BIN = previous
    resetCodexQueueCache()
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a failed desktop delivery is reported and leaves the message visible', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-fail-'))
  const { bin } = fakeCodex(dir, { fail: true })
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  try {
    await withCodexBin(bin, async () => {
      w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
      w.userPrompt({
        session_id: 'cx-desk', cwd: '/work', text: 'hello', keys: null,
        agent: 'codex', agent_desktop: true,
      })
      w.receive(msg('presence', { away: true }, null as any))
      w.receive(msg('prompt', { text: 'will fail' }, 'cx-desk'))
      expect(await waitFor(() => out(w).some((m) => m.type === 'delivery_failed'))).toBe(true)
      const failed = out(w).find((m) => m.type === 'delivery_failed')
      expect(failed?.body.error).toContain('thread is not loaded')
      expect(out(w).map((m) => m.type)).not.toContain('delivered')
      expect(w.typed).toHaveLength(0)
    })
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a restart during a desktop send fails it but delivers still-queued messages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-recover-'))
  const { bin, log } = fakeCodex(dir)
  const w = new Watcher(':memory:', { home: dir, perchHome: dir })
  try {
    await withCodexBin(bin, async () => {
      w.sessionStart({ session_id: 'cx-desk', cwd: '/work', keys: null, agent: 'codex', agent_desktop: true })
      w.userPrompt({
        session_id: 'cx-desk', cwd: '/work', text: 'hello', keys: null, agent: 'codex', agent_desktop: true,
      })
      w.away = true
      w.db.run('insert into inbox values (?, ?, ?, ?, ?)', ['inflight', 'cx-desk', 'prompt', '{"text":"hi"}', 'typing'])
      w.db.run('insert into inbox values (?, ?, ?, ?, ?)', ['waiting', 'cx-desk', 'prompt', '{"text":"resume"}', 'queued'])
      w.recoverDesktopDeliveries()
      const failed = out(w).find((m) => m.type === 'delivery_failed')
      expect(failed?.body.ids).toEqual(['inflight'])
      expect(failed?.body.error).toContain('restarted')
      expect((w.db.query('select state from inbox where id = ?').get('inflight') as { state: string }).state).toBe('uncertain')
      expect(await waitFor(() => out(w).some((m) => m.type === 'delivered'))).toBe(true)
      expect(JSON.parse(readFileSync(log, 'utf8').trim()))
        .toEqual(['queue', '--thread=cx-desk', '--message=resume'])
    })
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const inboxState = (w: Watcher, id: string) =>
  (w.db.query('select state from inbox where id = ?').get(id) as { state: string } | null)?.state
const deliveredIds = (w: Watcher) =>
  out(w).filter((m) => m.type === 'delivered').flatMap((m) => m.body.ids as string[])

const desktopSession = (w: Watcher, id = 'cx-desk', agent = 'codex') => {
  w.sessionStart({ session_id: id, cwd: '/work', keys: null, agent, agent_desktop: true })
  w.userPrompt({ session_id: id, cwd: '/work', text: 'existing', keys: null, agent, agent_desktop: true })
  w.away = true
}

test('desktop delivery serializes one prompt at a time per session and acknowledges in order', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-serial-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseA!: () => void
  const blocked = new Promise<void>((resolve) => { releaseA = resolve })
  codexAdapter.sendDesktopPrompt = async ({ text }) => {
    calls.push(`start ${text}`)
    if (text === 'A') await blocked
    calls.push(`done ${text}`)
    return { ok: true }
  }
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'A' }, 'cx-desk', 'A-id'))
    w.receive(msg('prompt', { text: 'B' }, 'cx-desk', 'B-id'))
    expect(await waitFor(() => calls.includes('start A'))).toBe(true)
    await Bun.sleep(20)
    expect(calls).toEqual(['start A']) // B must not start while A is in flight
    releaseA()
    expect(await waitFor(() => inboxState(w, 'B-id') === 'delivered')).toBe(true)
    expect(calls).toEqual(['start A', 'done A', 'start B', 'done B'])
    expect(deliveredIds(w)).toEqual(['A-id', 'B-id'])
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('switching Home mid-send leaves the next desktop prompt queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-home-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseA!: () => void
  const blocked = new Promise<void>((resolve) => { releaseA = resolve })
  codexAdapter.sendDesktopPrompt = async ({ text }) => {
    calls.push(text)
    if (text === 'A') await blocked
    return { ok: true }
  }
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'A' }, 'cx-desk', 'A-id'))
    w.receive(msg('prompt', { text: 'B' }, 'cx-desk', 'B-id'))
    expect(await waitFor(() => calls.includes('A'))).toBe(true)
    w.receive(msg('presence', { away: false }, null as any))
    releaseA()
    expect(await waitFor(() => inboxState(w, 'A-id') === 'delivered')).toBe(true)
    await Bun.sleep(30)
    expect(calls).toEqual(['A']) // B waited for the next Away
    expect(inboxState(w, 'B-id')).toBe('queued')
    w.receive(msg('presence', { away: true }, null as any))
    expect(await waitFor(() => inboxState(w, 'B-id') === 'delivered')).toBe(true)
    expect(calls).toEqual(['A', 'B'])
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an approval opened mid-send leaves the next desktop prompt queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-approval-mid-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseA!: () => void
  const blocked = new Promise<void>((resolve) => { releaseA = resolve })
  codexAdapter.sendDesktopPrompt = async ({ text }) => {
    calls.push(text)
    if (text === 'A') await blocked
    return { ok: true }
  }
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'A' }, 'cx-desk', 'A-id'))
    w.receive(msg('prompt', { text: 'B' }, 'cx-desk', 'B-id'))
    expect(await waitFor(() => calls.includes('A'))).toBe(true)
    w.db.run(
      'insert into pending_perms (id, session_id, tool, input, created, last_poll) values (?, ?, ?, ?, ?, ?)',
      ['perm-mid', 'cx-desk', 'Bash', '{}', Date.now(), Date.now()],
    )
    releaseA()
    expect(await waitFor(() => inboxState(w, 'A-id') === 'delivered')).toBe(true)
    await Bun.sleep(30)
    expect(calls).toEqual(['A'])
    expect(inboxState(w, 'B-id')).toBe('queued')
    w.db.run('update pending_perms set decision = ? where id = ?', ['{"behavior":"allow"}', 'perm-mid'])
    await w.flush('cx-desk') // the approval resolver/finish path frees the gate
    expect(await waitFor(() => inboxState(w, 'B-id') === 'delivered')).toBe(true)
    expect(calls).toEqual(['A', 'B'])
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ending the session mid-send fails the remaining desktop prompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-end-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseA!: () => void
  const blocked = new Promise<void>((resolve) => { releaseA = resolve })
  codexAdapter.sendDesktopPrompt = async ({ text }) => {
    calls.push(text)
    if (text === 'A') await blocked
    return { ok: true }
  }
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'A' }, 'cx-desk', 'A-id'))
    w.receive(msg('prompt', { text: 'B' }, 'cx-desk', 'B-id'))
    expect(await waitFor(() => calls.includes('A'))).toBe(true)
    w.db.run(`update sessions set ended = 1 where id = 'cx-desk'`)
    releaseA()
    expect(await waitFor(() => inboxState(w, 'B-id') === 'failed')).toBe(true)
    expect(calls).toEqual(['A'])
    expect(out(w).find((m) => m.type === 'delivery_failed')?.body.ids).toEqual(['B-id'])
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('different desktop sessions deliver concurrently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-parallel-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseA!: () => void
  const blocked = new Promise<void>((resolve) => { releaseA = resolve })
  codexAdapter.sendDesktopPrompt = async ({ text }) => {
    calls.push(`start ${text}`)
    if (text === 'A1') await blocked
    calls.push(`done ${text}`)
    return { ok: true }
  }
  try {
    desktopSession(w, 'cx-1')
    desktopSession(w, 'cx-2')
    w.receive(msg('prompt', { text: 'A1' }, 'cx-1', 'A1-id'))
    w.receive(msg('prompt', { text: 'B2' }, 'cx-2', 'B2-id'))
    expect(await waitFor(() => calls.includes('done B2'))).toBe(true)
    expect(calls).toEqual(['start A1', 'start B2', 'done B2'])
    releaseA()
    expect(await waitFor(() => inboxState(w, 'A1-id') === 'delivered')).toBe(true)
    expect(calls).toEqual(['start A1', 'start B2', 'done B2', 'done A1'])
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a restart leaves only the in-flight desktop prompt uncertain and delivers the queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-crash-'))
  const db = join(dir, 'perch.db')
  const original = codexAdapter.sendDesktopPrompt
  const calls: string[] = []
  let releaseB!: () => void
  const blockedB = new Promise<void>((resolve) => { releaseB = resolve })
  let impl: (text: string) => Promise<{ ok: boolean }> = async (text) => {
    calls.push(text)
    if (text === 'B') await blockedB
    return { ok: true }
  }
  codexAdapter.sendDesktopPrompt = async ({ text }) => impl(text)
  const w1 = new Watcher(db, { home: dir, perchHome: dir, env: {} })
  let w2: Watcher | null = null
  try {
    desktopSession(w1)
    w1.receive(msg('prompt', { text: 'A' }, 'cx-desk', 'A-id'))
    w1.receive(msg('prompt', { text: 'B' }, 'cx-desk', 'B-id'))
    w1.receive(msg('prompt', { text: 'C' }, 'cx-desk', 'C-id'))
    expect(await waitFor(() => calls.includes('B'))).toBe(true)
    expect(inboxState(w1, 'A-id')).toBe('delivered')
    expect(inboxState(w1, 'B-id')).toBe('submitting')
    expect(inboxState(w1, 'C-id')).toBe('queued')
    w1.db.close() // the crash: no commit for B, C never claimed
    releaseB()
    await Bun.sleep(40)

    const afterRestart: string[] = []
    impl = async (text) => { afterRestart.push(text); return { ok: true } }
    w2 = new Watcher(db, { home: dir, perchHome: dir, env: {} })
    w2.away = true
    w2.recoverDesktopDeliveries()
    expect(await waitFor(() => inboxState(w2!, 'C-id') === 'delivered')).toBe(true)
    expect(inboxState(w2, 'B-id')).toBe('uncertain')
    expect(afterRestart).toEqual(['C']) // never resend the uncertain prompt
    const failed = out(w2).find((m) => m.type === 'delivery_failed')
    expect(failed?.body.ids).toEqual(['B-id'])
    // A's acknowledgment was committed atomically with its inbox state before the crash.
    expect(deliveredIds(w2)).toEqual(expect.arrayContaining(['A-id', 'C-id']))
    expect(deliveredIds(w2)).not.toContain('B-id')
  } finally {
    codexAdapter.sendDesktopPrompt = original
    try { w1.db.close() } catch {}
    try { w2?.db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a rejected desktop prompt is failed immediately and not retried on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-reject-'))
  const db = join(dir, 'perch.db')
  const original = codexAdapter.sendDesktopPrompt
  codexAdapter.sendDesktopPrompt = async () => ({ ok: false, error: 'rejected' })
  let w = new Watcher(db, { home: dir, perchHome: dir, env: {} })
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'no' }, 'cx-desk', 'no-id'))
    expect(await waitFor(() => inboxState(w, 'no-id') === 'failed')).toBe(true)
    expect(out(w).find((m) => m.type === 'delivery_failed')?.body.error).toBe('rejected')
    w.db.close()
    w = new Watcher(db, { home: dir, perchHome: dir, env: {} })
    w.recoverDesktopDeliveries()
    expect(out(w).filter((m) => m.type === 'delivery_failed')).toHaveLength(1)
    expect(inboxState(w, 'no-id')).toBe('failed')
  } finally {
    codexAdapter.sendDesktopPrompt = original
    try { w.db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('desktop echo suppression survives a watcher restart and pairs each id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-echo-'))
  const db = join(dir, 'perch.db')
  const original = codexAdapter.sendDesktopPrompt
  codexAdapter.sendDesktopPrompt = async () => ({ ok: true })
  const w1 = new Watcher(db, { home: dir, perchHome: dir, env: {} })
  let w2: Watcher | null = null
  try {
    setPhones(w1, [{ name: 'p', pubkey: KEY_A, phone_echo: 1 }])
    desktopSession(w1)
    w1.receive(msg('prompt', { text: 'first' }, 'cx-desk', 'first-id'))
    w1.receive(msg('prompt', { text: 'same' }, 'cx-desk', 'same-1'))
    w1.receive(msg('prompt', { text: 'same' }, 'cx-desk', 'same-2'))
    expect(await waitFor(() => deliveredIds(w1).length === 3)).toBe(true)
    w1.db.close()

    w2 = new Watcher(db, { home: dir, perchHome: dir, env: {} })
    w2.away = true
    const before = out(w2).filter((m) => m.type === 'user_prompt').length // canonical dispatch echoes
    w2.userPrompt({ session_id: 'cx-desk', cwd: '/work', text: 'first', keys: null, agent: 'codex', agent_desktop: true })
    w2.userPrompt({ session_id: 'cx-desk', cwd: '/work', text: 'same', keys: null, agent: 'codex', agent_desktop: true })
    w2.userPrompt({ session_id: 'cx-desk', cwd: '/work', text: 'same', keys: null, agent: 'codex', agent_desktop: true })
    expect(out(w2).filter((m) => m.type === 'user_prompt')).toHaveLength(before) // no second bubble
    const submitted = out(w2).filter((m) => m.type === 'delivered' && m.body.stage === 'submitted')
      .flatMap((m) => m.body.ids)
    expect(submitted).toEqual(['first-id', 'same-1', 'same-2'])
    // A later prompt with no echo record is a real prompt, not a suppressed one.
    w2.userPrompt({ session_id: 'cx-desk', cwd: '/work', text: 'different', keys: null, agent: 'codex', agent_desktop: true })
    expect(out(w2).filter((m) => m.type === 'user_prompt')).toHaveLength(before + 1)
    // Another conversation containing the same text cannot consume these records.
    w2.userPrompt({ session_id: 'cx-other', cwd: '/other', text: 'first', keys: null, agent: 'codex', agent_desktop: true })
    expect(out(w2).filter((m) => m.type === 'user_prompt').some((m) => m.session_id === 'cx-other')).toBe(true)
  } finally {
    codexAdapter.sendDesktopPrompt = original
    try { w1.db.close() } catch {}
    try { w2?.db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an expired desktop echo is pruned instead of suppressing a later prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-desk-echo-ttl-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = codexAdapter.sendDesktopPrompt
  codexAdapter.sendDesktopPrompt = async () => ({ ok: true })
  try {
    desktopSession(w)
    w.receive(msg('prompt', { text: 'old' }, 'cx-desk', 'old-id'))
    expect(await waitFor(() => inboxState(w, 'old-id') === 'delivered')).toBe(true)
    w.desktopEchoTtlMs = 0
    const before = out(w).filter((m) => m.type === 'user_prompt').length
    w.userPrompt({ session_id: 'cx-desk', cwd: '/work', text: 'old', keys: null, agent: 'codex', agent_desktop: true })
    expect(out(w).filter((m) => m.type === 'user_prompt')).toHaveLength(before + 1)
  } finally {
    codexAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an old relay never receives update_progress checkpoints, while direct phones still do', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const machine = new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const localPub = (generateKeyPairSync('x25519').publicKey.export({ format: 'jwk' }) as any).x as string
  const w = new Watcher(':memory:', { home: HOME, env: {} })
  w.set('phones', '[]')
  // A directly paired phone means progress must still be stored for the direct reader even when
  // the relay is too old to acknowledge it.
  w.db.run(
    `insert into paired_phones (pubkey, name, e2e, phone_echo, token_hash, created, last_seen, baseline, revoked)
     values (?, 'local', 2, 1, 'hash', ?, ?, 0, 0)`,
    [localPub, Date.now(), Date.now()],
  )
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json()
      seen.push(body)
      // An old relay accepts known types but silently drops update_progress (it is absent from
      // its allowlist, so it never enters the ack list).
      const acked = (body.outbox ?? []).filter((m: any) => m.type !== 'update_progress').map((m: any) => m.id)
      return Response.json({ acked, inbox: [], cursor: 0, phones: [], relay_protocol: 5 })
    },
  })
  try {
    w.emitUpdateProgress('pulling', 15) // queued before the handshake: sent once, then forgotten
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    expect(await waitFor(() => w.relayHandshake)).toBe(true)
    expect(await waitFor(() =>
      (w.db.query(
        `select relay_acked from outbox where json_extract(json, '$.type') = 'update_progress' order by seq limit 1`,
      ).get() as any)?.relay_acked === 1,
    )).toBe(true)
    // A checkpoint after the handshake is marked relay-acked at insert: it never enters the
    // relay outbox, but stays available to direct phones.
    w.emitUpdateProgress('pulled', 60)
    const progress = w.db.query(
      `select relay_acked from outbox where json_extract(json, '$.type') = 'update_progress' order by seq`,
    ).all() as { relay_acked: number }[]
    expect(progress).toHaveLength(2)
    expect(progress[1]!.relay_acked).toBe(1)
    // Essential messages still go to the relay normally.
    w.emit('delivered', 's1', { ids: ['x'] })
    expect(await waitFor(() => seen.some((b) => b.outbox?.some((m: any) => m.type === 'delivered')))).toBe(true)
    await Bun.sleep(50)
    expect(seen.slice(1).every((b) => !b.outbox?.some((m: any) => m.type === 'update_progress'))).toBe(true)
  } finally {
    server.stop(true)
  }
})

test('an old relay retires session_context rows instead of blocking later replies', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const machine = new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const w = new Watcher(':memory:', { home: HOME, env: {} })
  w.set('phones', '[]')
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json()
      seen.push(body)
      // 0.4.9 has no session_context in its allowlist and never acknowledges it.
      const acked = (body.outbox ?? []).filter((m: any) => m.type !== 'session_context').map((m: any) => m.id)
      return Response.json({ acked, inbox: [], cursor: 0, phones: [], relay_protocol: 9 })
    },
  })
  try {
    // More context rows than one upload window, all queued before the protocol is known.
    for (let i = 0; i < 105; i++) w.emit('session_context', 's1', { used: i })
    w.emit('agent_reply', 's1', { text: 'hello' }, true)
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    // The handshake retires the unsupported rows; the reply behind them still reaches the relay.
    expect(await waitFor(() => seen.some((b) => b.outbox?.some((m: any) => m.type === 'agent_reply')))).toBe(true)
    const replyIndex = seen.findIndex(b => b.outbox?.some((m: any) => m.type === 'agent_reply'))
    expect(seen.slice(0, replyIndex).every(b => b.wait === 0)).toBe(true)
    expect(await waitFor(() =>
      (w.db.query(
        `select count(*) n from outbox where json_extract(json, '$.type') = 'session_context' and relay_acked = 0`,
      ).get() as any)?.n === 0,
    )).toBe(true)
  } finally {
    server.stop(true)
  }
})

test('a protocol-6 relay acknowledges update_progress', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const machine = new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const w = new Watcher(':memory:', { home: HOME, env: {} })
  w.set('phones', '[]')
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json()
      seen.push(body)
      return Response.json({
        acked: (body.outbox ?? []).map((m: any) => m.id), inbox: [], cursor: 0, phones: [], relay_protocol: 6,
      })
    },
  })
  try {
    w.emitUpdateProgress('pulling', 15)
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    expect(await waitFor(() => seen.some((b) => b.outbox?.some((m: any) => m.type === 'update_progress')))).toBe(true)
    // Acknowledged and then pruned: the checkpoint does not stay in the outbox.
    expect(await waitFor(() =>
      (w.db.query(
        `select count(*) n from outbox where json_extract(json, '$.type') = 'update_progress'`,
      ).get() as any)?.n === 0,
    )).toBe(true)
  } finally {
    server.stop(true)
  }
})

test('a phone update that is already current reports ready and does not restart', async () => {
  const { w } = typing()
  w.perchHome = mkdtempSync(join(tmpdir(), 'perch-update-home-'))
  w.updateDir = checkout()
  w.git = async (args) => args[0] === 'rev-parse'
    ? { code: 0, out: 'same\n', err: '' }
    : { code: 0, out: '', err: '' }
  const restarts = noRestart(w)
  w.receive(msg('update', {}))
  expect(await waitFor(() => out(w).some((m) => m.type === 'update_result'))).toBe(true)
  expect(out(w).filter((m) => m.type === 'update_progress').map((m) => m.body.phase))
    .toEqual(['pulling', 'ready'])
  expect(restarts()).toBe(0)
  expect(w.get('update_pending') ?? '0').toBe('0')
})

test('a slow pull reports progress before it finishes and refuses a concurrent update', async () => {
  const { w } = typing()
  w.perchHome = mkdtempSync(join(tmpdir(), 'perch-update-home-'))
  w.updateDir = checkout()
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  w.git = async (args) => {
    if (args[0] === 'rev-parse') return { code: 0, out: 'same\n', err: '' }
    if (args[0] === 'pull') { await blocked; return { code: 0, out: '', err: '' } }
    return { code: 0, out: '', err: '' }
  }
  const restarts = noRestart(w)
  w.receive(msg('update', {}))
  expect(await waitFor(() => out(w).some((m) => m.type === 'update_progress' && m.body.phase === 'pulling'))).toBe(true)
  w.receive(msg('update', {}))
  expect(await waitFor(() => out(w).some((m) =>
    m.type === 'update_result' && String(m.body.error).includes('already running'),
  ))).toBe(true)
  release()
  expect(await waitFor(() => out(w).some((m) => m.type === 'update_progress' && m.body.phase === 'ready'))).toBe(true)
  expect(restarts()).toBe(0)
})

test('a failed pull reports failed and clears the update marker', async () => {
  const { w } = typing()
  w.perchHome = mkdtempSync(join(tmpdir(), 'perch-update-home-'))
  w.updateDir = checkout()
  w.git = async (args) => args[0] === 'pull'
    ? { code: 1, out: '', err: 'fatal: nope\n' }
    : { code: 0, out: 'same\n', err: '' }
  w.receive(msg('update', {}))
  expect(await waitFor(() => out(w).some((m) => m.type === 'update_result'))).toBe(true)
  const result = out(w).find((m) => m.type === 'update_result')
  expect(result?.body.ok).toBe(false)
  expect(String(result?.body.error)).toContain('fatal: nope')
  expect(out(w).filter((m) => m.type === 'update_progress').map((m) => m.body.phase))
    .toEqual(['pulling', 'failed'])
})

test('an installed but offline Antigravity sidecar is not advertised as available', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-sidecar-offline-'))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  installAntigravitySidecar({ homeDir: dir, perchHome: dir, bunPath: '/opt/bun' })
  try {
    w.sessionStart({ session_id: 'ag-desk', cwd: '/work', keys: null, agent: 'antigravity', agent_desktop: true })
    w.userPrompt({ session_id: 'ag-desk', cwd: '/work', text: 'hello', keys: null, agent: 'antigravity', agent_desktop: true })
    expect(w.canReceivePrompts('antigravity', true)).toBe(false) // manifest without a running bridge

    const sock = antigravitySidecarSocket(dir)
    mkdirSync(dirname(sock), { recursive: true })
    const bridge = Bun.serve({ unix: sock, fetch: () => Response.json({ ok: true }) })
    try {
      w.desktopHealth.clear() // drop the probe that ran while the bridge was absent
      await w.probeDesktopHealthAll()
      expect(await waitFor(() => w.canReceivePrompts('antigravity', true))).toBe(true)
      const starts = out(w).filter((m) => m.type === 'session_start' && m.session_id === 'ag-desk')
      expect(starts.at(-1)?.body.can_receive_prompts).toBe(true)
    } finally {
      bridge.stop(true)
    }
    await w.probeDesktopHealthAll()
    expect(w.canReceivePrompts('antigravity', true)).toBe(false)
  } finally {
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a disabled Antigravity sidecar never receives a prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-sidecar-disabled-'))
  mkdirSync(dirname(antigravityConfigPath(dir)), { recursive: true })
  writeFileSync(antigravityConfigPath(dir), JSON.stringify({ sidecars: { perch: { enabled: false } } }))
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = antigravityAdapter.sendDesktopPrompt
  let sends = 0
  antigravityAdapter.sendDesktopPrompt = async () => { sends++; return { ok: true } }
  try {
    w.sessionStart({ session_id: 'ag-desk', cwd: '/work', keys: null, agent: 'antigravity', agent_desktop: true })
    w.userPrompt({ session_id: 'ag-desk', cwd: '/work', text: 'hello', keys: null, agent: 'antigravity', agent_desktop: true })
    w.away = true
    w.receive(msg('prompt', { text: 'blocked' }, 'ag-desk', 'blocked-id'))
    expect(await waitFor(() => inboxState(w, 'blocked-id') === 'failed')).toBe(true)
    expect(sends).toBe(0)
    expect(String(out(w).find((m) => m.type === 'delivery_failed')?.body.error)).toContain('turned off')
  } finally {
    antigravityAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a temporarily unavailable sidecar leaves the prompt queued', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-sidecar-wait-'))
  installAntigravitySidecar({ homeDir: dir, perchHome: dir, bunPath: '/opt/bun' })
  const w = new Watcher(':memory:', { home: dir, perchHome: dir, env: {} })
  const original = antigravityAdapter.sendDesktopPrompt
  let sends = 0
  antigravityAdapter.sendDesktopPrompt = async () => { sends++; return { ok: true } }
  try {
    w.sessionStart({ session_id: 'ag-desk', cwd: '/work', keys: null, agent: 'antigravity', agent_desktop: true })
    w.userPrompt({ session_id: 'ag-desk', cwd: '/work', text: 'hello', keys: null, agent: 'antigravity', agent_desktop: true })
    w.away = true
    w.receive(msg('prompt', { text: 'wait' }, 'ag-desk', 'wait-id'))
    await Bun.sleep(60)
    expect(sends).toBe(0)
    expect(inboxState(w, 'wait-id')).toBe('queued')
    expect(out(w).some((m) => m.type === 'delivery_failed')).toBe(false)
  } finally {
    antigravityAdapter.sendDesktopPrompt = original
    w.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a phone answer to a terminal-owned approval is typed into the CLI prompt', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.away = true
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: true,
    lines: [
      { text: 'Yes, proceed', highlight: false, selected: true },
      { text: 'No, continue without running it', highlight: false, selected: false },
    ],
  }) as any

  const res = await w.startPermission({ session_id: 'cx', tool_name: 'Bash', tool_input: {}, keys: '/tmp/k.sock' })
  expect(res).toMatchObject({ defer: true })
  const row = w.db.query('select id from pending_perms where session_id = ?').get('cx') as { id: string }
  w.receive(msg('decision', { request_id: row.id, behavior: 'allow' }, 'cx'))
  expect(await waitFor(() => sent.includes('y'))).toBe(true)
  expect(await waitFor(() => out(w).some((m) => m.type === 'decision_result' && m.body.ok === true))).toBe(true)
})

test('an agy phone answer presses the numbered menu option', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 'ag', cwd: '/x', keys: '/tmp/a.sock', agent: 'agy' })
  w.away = true
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: false,
    // The launcher reports screen cells, not plain strings.
    lines: [
      { text: 'Allow creation of this file?', highlight: false, selected: false },
      { text: '> 1. Yes, allow creation', highlight: false, selected: true },
      { text: '  2. Yes, and always allow non-workspace access', highlight: false, selected: false },
      { text: '  3. No, deny creation', highlight: false, selected: false },
    ],
  }) as any

  const res = await w.startPermission({ session_id: 'ag', tool_name: 'write_file', tool_input: {}, keys: '/tmp/a.sock' })
  expect(res).toMatchObject({ defer: true })
  const row = w.db.query('select id from pending_perms where session_id = ?').get('ag') as { id: string }
  w.receive(msg('decision', { request_id: row.id, behavior: 'deny' }, 'ag'))
  expect(await waitFor(() => sent.includes('3'))).toBe(true)
  expect(await waitFor(() => out(w).some((m) => m.type === 'decision_result' && m.body.ok === true))).toBe(true)
})

test('a phone answer is not typed once the CLI prompt is gone', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.terminalPromptWaitMs = 300
  const sent: string[] = []
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.away = true
  // Answered at the terminal: the approval overlay is no longer on screen.
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 2, menu: false,
    lines: [{ text: '$ ', highlight: false, selected: false }],
  }) as any

  await w.startPermission({ session_id: 'cx', tool_name: 'Bash', tool_input: {}, keys: '/tmp/k.sock' })
  const row = w.db.query('select id from pending_perms where session_id = ?').get('cx') as { id: string }
  w.receive(msg('decision', { request_id: row.id, behavior: 'deny' }, 'cx'))
  expect(await waitFor(() => out(w).some((m) => m.type === 'request_expired'))).toBe(true)
  await Bun.sleep(20)
  expect(sent).toEqual([])
  expect(out(w).some((m) => m.type === 'decision_result' && m.body.ok === false)).toBe(true)
})

test('a desktop session appears when the user actually prompts it', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  expect(out(w).map((m) => m.type)).not.toContain('session_start')

  w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'real question', keys: null, agent: 'codex', agent_desktop: true })
  const types = out(w).map((m) => m.type)
  expect(types).toContain('session_start')
  expect(types.indexOf('session_start')).toBeLessThan(types.indexOf('user_prompt'))

  // A suggestion request in an already-live chat stays invisible and its JSON stays out of the thread.
  w.userPrompt({ session_id: 'desk', cwd: '/x', text: SUGGESTION, keys: null, agent: 'codex', agent_desktop: true })
  await w.stop({ session_id: 'desk', cwd: '/x', text: '{"suggestion":"follow up"}', keys: null })
  const replies = out(w).filter((m) => m.type === 'agent_reply').map((m) => m.body.text)
  expect(replies).not.toContain('{"suggestion":"follow up"}')
})

test('a swallowed Enter is pressed again; text Claude Code never takes is reported, not delivered', async () => {
  const retried = recording((enter) => enter === 2)
  retried.w.receive(msg('prompt', { text: 'second try' }))
  await Bun.sleep(300)
  expect(retried.sent.filter((k) => k === '\r')).toHaveLength(2)
  expect(out(retried.w).map((m) => m.type)).toContain('delivered')

  const lost = recording(() => false)
  lost.w.receive(msg('prompt', { text: 'into the void' }))
  await Bun.sleep(400)
  const types = out(lost.w).map((m) => m.type)
  expect(types).not.toContain('delivered')
  expect(out(lost.w).find((m) => m.type === 'delivery_failed').body.error).toBe('not taken')
})

test('phone text cannot escape the paste to press keys', async () => {
  const { w, sent } = typing()
  w.receive(msg('prompt', { text: 'hi\x1b[201~\r\x03' }))
  await settle()
  expect(sent[0]).toBe(PASTE('hi[201~'))
})

test('laptop prompts are reported; the echo of a phone-typed prompt is not', async () => {
  const { w } = typing()
  setPhones(w, [{ name: 'native', pubkey: KEY_A, phone_echo: 1 }])
  const phone = msg('prompt', { text: 'from phone' })
  w.receive(phone)
  await settle()
  // flush reports the phone prompt up itself, tagged with the down id it came from
  const prompts = out(w).filter((m) => m.type === 'user_prompt')
  expect(prompts.map((m) => m.body)).toEqual([{ cwd: '/x', text: 'from phone', phone_msg_id: phone.id }])
  expect(prompts.map((m) => m.to)).toEqual([[KEY_A]]) // only phones that can dedupe it

  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from phone' }) // UserPromptSubmit echo
  expect(out(w).filter((m) => m.type === 'user_prompt')).toEqual(prompts)

  // agy's PreInvocation fires again after a tool step with the same lastUserInput.
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from phone' })
  expect(out(w).filter((m) => m.type === 'user_prompt')).toEqual(prompts)

  // A genuinely repeated phone message still reports its own echo.
  const again = msg('prompt', { text: 'from phone' })
  w.receive(again)
  await settle()
  const repeated = out(w).filter((m) => m.type === 'user_prompt')
  expect(repeated).toHaveLength(2)
  expect(repeated.at(-1)?.body.phone_msg_id).toBe(again.id)
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from phone' }) // the agent takes it

  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'typed at the laptop' })
  const laptop = out(w).filter((m) => m.type === 'user_prompt').at(-1)
  expect(laptop.body).toEqual({ cwd: '/x', text: 'typed at the laptop' })
  expect(laptop.to).toBeUndefined() // a laptop-typed prompt still goes to every phone

  // A new turn starts fresh: the same text typed later is a real prompt again.
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done', keys: '/tmp/k.sock' })
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from phone' })
  expect(out(w).filter((m) => m.type === 'user_prompt').at(-1)?.body.text).toBe('from phone')
})

test('a phone prompt Claude Code takes is echoed up with its source id', async () => {
  const { w } = recording(() => true)
  setPhones(w, [{ name: 'native', pubkey: KEY_A, phone_echo: 1 }])
  const m = msg('prompt', { text: 'check the logs' })
  w.receive(m)
  await Bun.sleep(50)
  const prompts = out(w).filter((x) => x.type === 'user_prompt')
  expect(prompts).toHaveLength(1)
  expect(prompts[0].body).toEqual({ cwd: '/x', text: 'check the logs', phone_msg_id: m.id })
  expect(prompts[0].to).toEqual([KEY_A])
  expect(prompts[0].notify).toBeUndefined() // the relay does not push prompts
  expect(out(w).map((x) => x.type)).toContain('delivered')
})

test('the prompt echo is sealed for exactly the phones that advertise the dedupe', async () => {
  const { w } = recording(() => true)
  setPhones(w, [
    { name: 'native', pubkey: KEY_A, phone_echo: 1 },
    { name: 'boolean', pubkey: KEY_C, phone_echo: true },
    { name: 'frozen', pubkey: KEY_B }, // the old app never advertises; no 0 and no true
  ])
  const m = msg('prompt', { text: 'check the logs' })
  w.receive(m)
  await Bun.sleep(50)
  const prompt = out(w).find((x) => x.type === 'user_prompt')!
  expect(prompt.to).toEqual([KEY_A, KEY_C])
  expect(prompt.body).toEqual({ cwd: '/x', text: 'check the logs', phone_msg_id: m.id })
  expect(out(w).map((x) => x.type)).toContain('delivered')
})

test('with no phone able to dedupe it, the echo is skipped but the prompt is delivered', async () => {
  const { w } = recording(() => true)
  setPhones(w, [{ name: 'frozen', pubkey: KEY_B }])
  const m = msg('prompt', { text: 'check the logs' })
  w.receive(m)
  await Bun.sleep(50)
  expect(out(w).filter((x) => x.type === 'user_prompt')).toEqual([])
  expect(out(w).find((x) => x.type === 'delivered').body.ids).toEqual([m.id])
})

test('a phone prompt that is not taken is not echoed up', async () => {
  const lost = recording(() => false)
  setPhones(lost.w, [{ name: 'native', pubkey: KEY_A, phone_echo: 1 }])
  lost.w.receive(msg('prompt', { text: 'into the void' }))
  await Bun.sleep(400)
  expect(out(lost.w).filter((m) => m.type === 'user_prompt')).toEqual([])
  expect(out(lost.w).find((m) => m.type === 'delivery_failed').body.error).toBe('not taken')

  const gone = typing() // its terminal socket is already gone
  setPhones(gone.w, [{ name: 'native', pubkey: KEY_A, phone_echo: 1 }])
  gone.w.end('s1', 'ended')
  gone.w.receive(msg('prompt', { text: 'after the end' }))
  await settle()
  expect(out(gone.w).filter((m) => m.type === 'user_prompt')).toEqual([])
  expect(out(gone.w).find((m) => m.type === 'delivery_failed').body.error).toBe('session ended')
})

test('a batch of queued prompts is echoed once per prompt, in order', async () => {
  const { w, sent } = recording(() => true)
  setPhones(w, [{ name: 'native', pubkey: KEY_A, phone_echo: 1 }])
  w.receive(msg('presence', { away: false }, null as any)) // hold the queue
  const one = msg('prompt', { text: 'one' })
  const two = msg('prompt', { text: 'two' })
  w.receive(one)
  w.receive(two)
  await settle()
  expect(sent).toEqual([])
  expect(out(w).filter((m) => m.type === 'user_prompt')).toEqual([])

  w.receive(msg('presence', { away: true }, null as any)) // the queue drains one prompt at a time
  await Bun.sleep(50)
  expect(sent).toEqual([PASTE('one'), '\r', PASTE('two'), '\r'])
  const prompts = out(w).filter((m) => m.type === 'user_prompt')
  expect(prompts.map((m) => m.body)).toEqual([
    { cwd: '/x', text: 'one', phone_msg_id: one.id },
    { cwd: '/x', text: 'two', phone_msg_id: two.id },
  ])
  expect(prompts.map((m) => m.to)).toEqual([[KEY_A], [KEY_A]])
  expect(out(w).filter((m) => m.type === 'delivered').flatMap((m) => m.body.ids)).toEqual([one.id, two.id])
})

test('background task notifications are notes, not laptop prompts', () => {
  const { w } = typing()
  const raw = `<task-notification>
<task-id>b69uwjcjn</task-id>
<status>completed</status>
<summary>Background command "Run the tests" completed (exit code 0)</summary>
</task-notification>`
  w.userPrompt({ session_id: 's1', cwd: '/x', text: raw })
  expect(out(w).filter((m) => m.type === 'user_prompt')).toEqual([])
  expect(out(w).find((m) => m.type === 'task_note')?.body).toEqual({
    cwd: '/x',
    status: 'completed',
    summary: 'Background command "Run the tests" completed (exit code 0)',
  })

  expect(taskNote('typed by a person')).toBeNull()
  expect(taskNote('<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>'))
    .toEqual({ status: 'unknown', summary: 'Stop hook feedback' })
  expect(taskNote('<task-notification><status>failed</status><result>boom</result></task-notification>'))
    .toEqual({ status: 'failed', summary: 'boom' })
})

test('repeated message ids are ignored', async () => {
  const { w, sent } = typing()
  const m = msg('prompt', { text: 'once' })
  w.receive(m)
  w.receive(m)
  await settle()
  expect(sent).toEqual([PASTE('once'), '\r'])
})

test('approvals: home → terminal; away → phone decides; a message meanwhile waits', async () => {
  const { w, sent } = typing({ away: false })
  expect(await w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} })).toBeNull()

  w.receive(msg('presence', { away: true }, null as any))
  const p1 = w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } })
  const req = out(w).find((m) => m.type === 'needs_attention')
  w.receive(msg('decision', { request_id: req.body.request_id, behavior: 'allow' }))
  expect(await p1).toEqual({ behavior: 'allow' })

  const p2 = w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} })
  w.receive(msg('prompt', { text: 'use git instead' }))
  await settle()
  expect(sent).toEqual([]) // queued; never typed into the open dialog

  const req2 = out(w).filter((m) => m.type === 'needs_attention').at(-1)
  w.receive(msg('decision', { request_id: req2.body.request_id, behavior: 'allow' }))
  expect(await p2).toEqual({ behavior: 'allow' })
  await settle()
  expect(sent).toEqual([]) // still waits for the turn to finish

  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(sent).toEqual([PASTE('use git instead'), '\r'])
})

test('an approval that timed out closes on the phone and blocks typing until the turn ends', async () => {
  const { w, sent } = typing()
  const ctrl = new AbortController()
  w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} }, ctrl.signal)
  const request_id = out(w).find((m) => m.type === 'needs_attention').body.request_id
  ctrl.abort() // hook timeout: dialog left open in the terminal
  expect(out(w).find((m) => m.type === 'request_expired').body).toEqual({ request_id })

  w.receive(msg('prompt', { text: 'later' }))
  w.receive(msg('command', { text: '/compact' }))
  await settle()
  expect(sent).toEqual([])
  expect(out(w).find((m) => m.type === 'command_result').body.ok).toBe(false)

  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(sent).toEqual([PASTE('later'), '\r'])
})

test('an approval hook that expires after the turn ended does not block typing', async () => {
  const { w, sent } = typing()
  const ctrl = new AbortController()
  w.permission({ session_id: 's1', tool_name: 'AskUserQuestion', tool_input: QUESTIONS }, ctrl.signal)
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  ctrl.abort() // the hook outlives its turn (answered in the terminal), then expires
  expect(w.status().blocked).toEqual([])

  w.receive(msg('prompt', { text: 'next' }))
  await settle()
  expect(sent).toContainEqual(PASTE('next'))
})

test('a prompt typed at the terminal unblocks queued phone messages', async () => {
  const { w, sent } = typing()
  const ctrl = new AbortController()
  w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} }, ctrl.signal)
  ctrl.abort() // hands the dialog to the terminal: typing stays off
  w.receive(msg('prompt', { text: 'later' }))
  await settle()
  expect(sent).toEqual([])

  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'typed at the terminal' })
  await settle()
  expect(sent).toEqual([PASTE('later'), '\r'])
})

test('an answer that arrives after the request expired is reported as invalid', () => {
  const { w } = typing()
  const ctrl = new AbortController()
  w.permission({ session_id: 's1', tool_name: 'AskUserQuestion', tool_input: QUESTIONS }, ctrl.signal)
  const request_id = out(w).find((m) => m.type === 'needs_attention').body.request_id
  ctrl.abort()

  const late = msg('decision', { request_id, behavior: 'allow', answers: { 'Which DB?': 'SQLite' } })
  w.receive(late)
  expect(out(w).find((m) => m.type === 'decision_result').body).toEqual({
    ref: late.id,
    ok: false,
    error: 'request expired',
  })
})

test('switching to Home hands a pending approval back to the terminal', async () => {
  const { w, sent } = typing()
  const pending = w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } })
  const request_id = out(w).find((m) => m.type === 'needs_attention').body.request_id

  w.receive(msg('presence', { away: false }, null as any))
  expect(await pending).toBeNull() // no decision: Claude Code shows its own prompt
  expect(out(w).find((m) => m.type === 'request_expired')?.body).toEqual({ request_id })

  const late = msg('decision', { request_id, behavior: 'allow' })
  w.receive(late)
  expect(out(w).find((m) => m.type === 'decision_result')?.body).toEqual({
    ref: late.id,
    ok: false,
    error: 'request expired',
  })

  // Home keeps phone text for later; it goes out when the machine is Away again
  w.receive(msg('prompt', { text: 'later' }))
  await settle()
  expect(sent).toEqual([])
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(sent).toEqual([])
  w.receive(msg('presence', { away: true }, null as any))
  await settle()
  expect(sent).toEqual([PASTE('later'), '\r'])
})

test('compact completion is reported and does not replay the compacted history', async () => {
  const { appendFileSync, mkdtempSync } = await import('node:fs')
  const t = `${mkdtempSync('/tmp/perch-t-')}/t.jsonl`
  const line = (text: string) => appendFileSync(t, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n')
  line('old history')

  const { w } = typing()
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript: t, source: 'compact' })
  expect(out(w).filter((m) => m.type === 'agent_reply')).toEqual([])

  const compact = out(w).find((m) => m.type === 'compact')!
  expect(compact.notify).toBe(true)

  line('Still reading after the compaction.')
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: {}, transcript: t })
  expect(out(w).filter((m) => m.type === 'agent_reply').map((m) => m.body.text))
    .toEqual(['Still reading after the compaction.'])
})

test('only away replies and notes ask the relay for a push', async () => {
  const away = typing()
  await away.w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(out(away.w).find((m) => m.type === 'agent_reply')?.notify).toBe(true)

  const home = typing({ away: false })
  await home.w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(out(home.w).find((m) => m.type === 'agent_reply')?.notify).toBeUndefined()

  away.w.userPrompt({ session_id: 's1', cwd: '/x', text: '<task-notification><status>completed</status><summary>Build done</summary></task-notification>' })
  expect(out(away.w).find((m) => m.type === 'task_note')?.notify).toBe(true)
})

test('text between tool calls pushes while away and stays quiet at home', async () => {
  const { appendFileSync, mkdtempSync } = await import('node:fs')
  const transcript = (name: string) => {
    const t = `${mkdtempSync(`/tmp/perch-${name}-`)}/t.jsonl`
    writeFileSync(t, '')
    return t
  }
  const text = (t: string, body: string) => appendFileSync(t, JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: body }] },
  }) + '\n')

  for (const away of [true, false]) {
    const { w } = typing({ away })
    const t = transcript(away ? 'away' : 'home')
    w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript: t })
    text(t, 'Still working.')
    w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: {}, transcript: t })
    const reply = out(w).find((m) => m.type === 'agent_reply' && m.body.text === 'Still working.')
    expect(reply?.body).toEqual({ text: 'Still working.', partial: true })
    // The relay cannot see the sealed body; the envelope carries the flag its push filter uses.
    expect(reply?.partial).toBe(true)
    expect(reply?.notify).toBe(away ? true : undefined)
  }
})

test('session gone: delivery fails visibly', async () => {
  const { w } = typing()
  w.keys = async () => { throw new Error('ECONNREFUSED') }
  w.receive(msg('prompt', { text: 'hello?' }))
  await settle()
  expect(out(w).find((m) => m.type === 'delivery_failed').body.error).toBe('session ended')
})

test('interrupt presses Esc in the session terminal', async () => {
  const { w, sent } = typing()
  w.receive(msg('interrupt', {}))
  await settle()
  expect(sent).toEqual(['\x1b'])
})

test('commands: only single-line slash commands get typed', async () => {
  const { w, sent } = typing()
  w.receive(msg('command', { text: '/compact' }))
  w.receive(msg('command', { text: '/compact\nrm -rf ~' }))
  await settle()
  expect(sent).toEqual(['/compact', '\r'])
})

test('commands: discovers user and project skills and nested command files', () => {
  const root = mkdtempSync(join(tmpdir(), 'perch-project-'))
  const home = mkdtempSync(join(tmpdir(), 'perch-home-'))
  mkdirSync(join(root, '.claude/skills/liquid-glass'), { recursive: true })
  writeFileSync(join(root, '.claude/skills/liquid-glass/SKILL.md'),
    '---\nname: liquid-glass\ndescription: Glass rules\n---\nbody')
  mkdirSync(join(root, '.claude/skills/hidden'), { recursive: true })
  writeFileSync(join(root, '.claude/skills/hidden/SKILL.md'),
    '---\nname: hidden\ndescription: Not for people\nuser-invocable: false\n---\n')
  mkdirSync(join(root, '.claude/commands/db'), { recursive: true })
  writeFileSync(join(root, '.claude/commands/db/migrate.md'), '---\ndescription: Migrate  the database\n---\n')
  mkdirSync(join(home, '.claude/commands'), { recursive: true })
  writeFileSync(join(home, '.claude/commands/deploy.md'), '---\ndescription: Ship it\n---\n')

  expect(discoverCommands(root, home)).toEqual([
    { name: 'db:migrate', description: 'Migrate the database' },
    { name: 'deploy', description: 'Ship it' },
    { name: 'liquid-glass', description: 'Glass rules' },
  ])
})

test('session start publishes the session commands once, then only on change', () => {
  const root = mkdtempSync(join(tmpdir(), 'perch-project-'))
  const home = mkdtempSync(join(tmpdir(), 'perch-home-'))
  mkdirSync(join(root, '.claude/commands'), { recursive: true })
  writeFileSync(join(root, '.claude/commands/deploy.md'), '---\ndescription: Ship it\n---\n')

  const w = new Watcher(':memory:', { home })
  w.sessionStart({ session_id: 's1', cwd: root, keys: null })
  const first = out(w).filter((m) => m.type === 'commands')
  expect(first).toHaveLength(1)
  expect(first[0].body).toEqual({ commands: [{ name: 'deploy', description: 'Ship it' }] })

  w.userPrompt({ session_id: 's1', cwd: root, text: 'hello' })
  expect(out(w).filter((m) => m.type === 'commands')).toHaveLength(1)

  writeFileSync(join(root, '.claude/commands/release.md'), '---\ndescription: Cut a release\n---\n')
  w.stop({ session_id: 's1', cwd: root, text: 'done' })
  expect(out(w).filter((m) => m.type === 'commands')).toHaveLength(2)
})

test('non-Claude sessions do not get Claude command discovery', () => {
  const root = mkdtempSync(join(tmpdir(), 'perch-project-'))
  const home = mkdtempSync(join(tmpdir(), 'perch-home-'))
  mkdirSync(join(root, '.claude/commands'), { recursive: true })
  writeFileSync(join(root, '.claude/commands/deploy.md'), '---\ndescription: Ship it\n---\n')
  const w = new Watcher(':memory:', { home })
  w.sessionStart({ session_id: 'cx', cwd: root, keys: null, agent: 'codex' })
  const cmd = out(w).find((m) => m.type === 'commands' && m.session_id === 'cx')
  expect(cmd?.body).toEqual({ commands: [] })
})

test('no launcher socket: interrupt reports failure', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: null })
  w.receive(msg('interrupt', {}))
  await settle()
  expect(out(w).find((m) => m.type === 'interrupted').body.ok).toBe(false)
})

test('sync: encrypted both ways; unsealed or stranger messages are dropped', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const phone = mk(), stranger = mk(), machine = mk()
  const { w, sent } = typing()
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  const down = (k: Keys, text: string) => { const m = msg('prompt', { text }); return { ...m, body: k.seal('down', m, [machine.pub]) } }
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const b = await req.json()
      seen.push(b)
      const phones = [{ name: 'iPhone', pubkey: phone.pub }]
      if (seen.length === 1) {
        return Response.json({
          acked: [], cursor: 7, phones,
          inbox: [down(stranger, 'evil'), msg('prompt', { text: 'plain' }), down(phone, 'from phone')],
        })
      }
      if (seen.length === 2) return Response.json({ acked: b.outbox.map((m: Msg) => m.id), inbox: [], cursor: 7, phones })
      await Bun.sleep(50)
      return Response.json({ acked: [], inbox: [], cursor: 7, phones })
    },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
  while (seen.length < 3) await Bun.sleep(5)
  server.stop(true)
  // Sync requests can finish between the paste and the asynchronous Enter keystroke.
  expect(await waitFor(() => sent.length >= 2)).toBe(true)
  expect(sent).toEqual([PASTE('from phone'), '\r'])
  expect(seen[0].outbox).toEqual([]) // no phone keys yet: nothing to seal for
  expect(seen[0].pubkey).toBe(machine.pub)
  expect(seen[0].version).toBe(VERSION)
  expect(seen[0].protocol).toBe(PROTOCOL)
  const reply = seen[1].outbox.find((m: Msg) => m.type === 'agent_reply')
  // The push filter gets an opaque per-session tag for each phone; other message types stay lean.
  expect(reply.push_tags).toEqual({ [phone.pub]: machine.pushTag(phone.pub, 's1') })
  expect(seen[1].outbox.find((m: Msg) => m.type === 'session_start').push_tags).toBeUndefined()
  expect(JSON.stringify(reply.body)).not.toContain('done')
  expect(phone.open('up', reply, [machine.pub])?.body).toEqual({ cwd: '/x', text: 'done' })
  expect(phone.open('up', { ...reply, session_id: 's2' }, [machine.pub])).toBeNull() // moved to another session
  // An away reply carries a separately sealed preview for the notification; it can't pass as the body.
  expect(phone.open('push', { ...reply, body: reply.preview }, [machine.pub])?.body).toEqual({ cwd: '/x', text: 'done' })
  expect(phone.open('up', { ...reply, body: reply.preview }, [machine.pub])).toBeNull()
  expect(seen[1].outbox.find((m: Msg) => m.type === 'session_start').preview).toBeUndefined()
  expect(seen[1].after).toBe(7)
  expect(w.status().phones).toEqual([{ name: 'iPhone', key: fingerprint(phone.pub) }])
})

test('push previews: one line for pushed messages only', () => {
  const { w } = typing()
  const p = (type: string, body: any, extra: Partial<Msg> = {}) => w.pushPreview({ ...msg(type, body), ...extra })
  expect(p('agent_reply', { cwd: '/w/app', text: 'Tests pass.\n\nPushed.' }, { notify: true })).toEqual({ cwd: '/w/app', text: 'Tests pass. Pushed.' })
  expect(p('agent_reply', { text: 'partial' })).toBeNull() // no push, no preview
  expect(p('needs_attention', { request_id: 'r1', tool_name: 'Bash', tool_input: { command: 'git push' } }))
    .toEqual({ cwd: '/x', text: 'Bash: git push', request_id: 'r1', kind: 'permission' })
  expect(p('needs_attention', { request_id: 'r2', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] } }))
    .toMatchObject({ text: 'Which DB?', kind: 'question' })
  expect(p('needs_attention', { request_id: 'r3', tool_name: 'ExitPlanMode', tool_input: { plan: '\n## Ship it\n- step' } }))
    .toMatchObject({ text: 'Plan: Ship it', kind: 'plan', request_id: 'r3' })
  expect(p('needs_attention', { tool_name: 'Bash', tool_input: {} }, { snapshot: true })).toBeNull()
  expect(p('task_note', { summary: 'Tests done' }, { notify: true })).toEqual({ cwd: '/x', text: 'Tests done' })
  // No text, but still a preview: it carries the sealed session for grouping and tapping.
  expect(p('compact', {}, { notify: true })).toEqual({ cwd: '/x', text: '' })
  expect(p('agent_reply', { text: 'x'.repeat(500) }, { notify: true })?.text.length).toBe(200)
})

test('sync: phones that read e2e 2 get session and time sealed inside; the rest keep v1', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const phone = mk(), oldPhone = mk(), machine = mk()
  const { w, sent } = typing()
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  const m = msg('prompt', { text: 'v2 prompt' })
  const down = phone.sealMessage('down', m, [machine.pub], 2)
  const seen: any[] = []
  let phones: any[] = [{ name: 'new', pubkey: phone.pub, e2e: 2 }]
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const b = await req.json()
      seen.push(b)
      if (seen.length === 1) return Response.json({ acked: [], cursor: 1, phones, inbox: [down] })
      if (seen.length === 3) phones = [...phones, { name: 'old', pubkey: oldPhone.pub }]
      if (seen.length > 4) await Bun.sleep(50)
      return Response.json({ acked: [], inbox: [], cursor: 1, phones })
    },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
  while (seen.length < 5) await Bun.sleep(5)
  server.stop(true)
  expect(seen[0].e2e).toBe(2) // the laptop reports what it reads
  expect(down).not.toHaveProperty('session_id')
  expect(await waitFor(() => sent.length >= 2)).toBe(true)
  expect(sent).toEqual([PASTE('v2 prompt'), '\r']) // the session came out of the seal
  const reply = seen[1].outbox.find((x: Msg) => x.type === 'agent_reply')
  expect(reply).not.toHaveProperty('session_id')
  expect(reply).not.toHaveProperty('ts')
  expect(phone.openMessage('up', reply, [machine.pub])).toMatchObject({ session_id: 's1', body: { cwd: '/x', text: 'done' } })
  // Once a phone that only reads v1 joins, everything goes out as v1 again.
  const forOld = seen.slice(3).flatMap((b) => b.outbox).filter((x: any) => x.body?.to?.[oldPhone.pub])
  expect(forOld.length).toBeGreaterThan(0) // its live snapshot
  expect(forOld.every((x: any) => x.body.e2e === 1 && x.session_id !== undefined)).toBe(true)
})

test('a newly paired phone gets a live snapshot sealed only to it', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const oldPhone = mk(), newPhone = mk(), machine = mk()
  const { w } = typing()
  w.db.run('delete from outbox')
  w.perms.set('req1', { session: 's1', tool: 'Bash', input: { command: 'ls' }, resolve: () => {} })
  w.set('phones', JSON.stringify([{ name: 'old', pubkey: oldPhone.pub }]))

  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const b = await req.json()
      seen.push(b)
      const phones = seen.length === 1
        ? [{ name: 'old', pubkey: oldPhone.pub }]
        : [{ name: 'old', pubkey: oldPhone.pub }, { name: 'new', pubkey: newPhone.pub }]
      return Response.json({ acked: b.outbox.map((m: Msg) => m.id), inbox: [], cursor: 1, phones })
    },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
  while (seen.length < 3) await Bun.sleep(5)
  server.stop(true)

  const snap = seen[2].outbox as Msg[]
  expect(snap.map((m) => m.type).sort()).toEqual(['commands', 'needs_attention', 'presence', 'session_start'])
  expect(snap.every((m) => m.to?.length === 1 && m.to[0] === newPhone.pub && m.snapshot === true)).toBe(true)

  const start = snap.find((m) => m.type === 'session_start')!
  const opened = newPhone.open('up', start, [machine.pub])?.body as any
  expect(opened).toMatchObject({ cwd: '/x' })
  expect(typeof opened.machine).toBe('string')
  expect(oldPhone.open('up', start, [machine.pub])).toBeNull()

  const attention = snap.find((m) => m.type === 'needs_attention')!
  expect(attention.session_id).toBe('s1')
  const openedAttention = newPhone.open('up', attention, [machine.pub])?.body as any
  expect(openedAttention.request_id).toBe('req1')
})

const QUESTIONS = {
  questions: [
    { question: 'Which DB?', header: 'DB', options: [{ label: 'SQLite' }, { label: 'Postgres' }], multiSelect: false },
    { question: 'Which tests?', header: 'Tests', options: [{ label: 'unit' }, { label: 'e2e' }], multiSelect: true },
  ],
}

test('questions: answers are merged into the original input; unknown or forged fields are ignored', () => {
  const d = toDecision('AskUserQuestion', QUESTIONS, {
    behavior: 'allow',
    answers: { 'Which DB?': 'Postgres', 'Which tests?': 'unit, e2e', 'Injected?': 'x' },
    updated_input: { questions: [] }, // a phone can't replace the input
  })
  expect(d).toEqual({ behavior: 'allow', updatedInput: { ...QUESTIONS, answers: { 'Which DB?': 'Postgres', 'Which tests?': 'unit, e2e' } } })
})

test('plan: approve echoes the plan; auto-accept edits is the strongest mode a phone can set', () => {
  const plan = { plan: '## Plan', planFilePath: '/p.md' }
  expect(toDecision('ExitPlanMode', plan, { behavior: 'allow' })).toEqual({ behavior: 'allow', updatedInput: plan })
  expect(toDecision('ExitPlanMode', plan, { behavior: 'allow', mode: 'acceptEdits' }).updatedPermissions)
    .toEqual([{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }])
  expect(toDecision('ExitPlanMode', plan, { behavior: 'allow', mode: 'bypassPermissions' }).updatedPermissions).toBeUndefined()
  expect(toDecision('ExitPlanMode', plan, { behavior: 'deny', message: 'add tests first' }))
    .toEqual({ behavior: 'deny', message: 'add tests first' })
})

test('tool activity: a compact, one-line summary and a detail, never the whole input', async () => {
  const { w } = typing()
  w.activity({
    session_id: 's1',
    cwd: '/x',
    tool_name: 'Bash',
    tool_input: { command: 'flutter test\n  --coverage', description: 'Run the tests' },
  })
  const a = out(w).find((m) => m.type === 'activity')
  expect(a.body).toEqual({ cwd: '/x', tool: 'Bash', summary: 'Run the tests', detail: 'flutter test\n  --coverage' })

  const edit = toolSummary('Edit', { file_path: '/w/app/lib/main.dart', old_string: 'secret', new_string: 'x' })
  expect(edit).toEqual({ tool: 'Edit', summary: 'main.dart', detail: '/w/app/lib/main.dart' })
  expect(toolSummary('Write', { file_path: '/w/notes.txt', content: 'secret' }).detail).toBe('/w/notes.txt')
  expect(toolSummary('NotebookEdit', { notebook_path: '/w/nb.ipynb', new_source: 'secret' }).summary).toBe('nb.ipynb')
  expect(toolSummary('Grep', { pattern: 'TODO', path: 'lib' }).summary).toBe('TODO')
  expect(toolSummary('run_command', { CommandLine: 'bun test' })).toEqual({
    tool: 'run_command', summary: 'bun test', detail: 'bun test',
  })
  expect(toolSummary('write_file', { TargetFile: '/w/app/a.ts', CodeContent: 'secret' }).detail).toBe('/w/app/a.ts')
})

test('a prompt hook trailing newline does not render a blank line', () => {
  const { w } = typing()
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from desktop\n' })
  expect(out(w).filter((m) => m.type === 'user_prompt').at(-1)?.body.text).toBe('from desktop')
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'line one\nline two\n\n' })
  expect(out(w).filter((m) => m.type === 'user_prompt').at(-1)?.body.text).toBe('line one\nline two')
})

test('a hook revives a conversation resumed inside the agent UI', () => {
  const { w } = typing()
  w.end('s1', 'test')
  expect((w.db.query('select ended from sessions where id = ?').get('s1') as { ended: number }).ended).toBe(1)

  // agy's -c / picker resumes an existing conversation without firing SessionStart; its first
  // prompt hook is proof the session is live again.
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'resumed', keys: '/tmp/k.sock', agent: 'agy' })
  expect(w.db.query('select agent, ended from sessions where id = ?').get('s1'))
    .toEqual({ agent: 'agy', ended: 0 })
  const start = out(w).filter((m) => m.type === 'session_start').at(-1)
  expect(start?.session_id).toBe('s1')
  expect(start?.body.agent).toBe('agy')
  expect(out(w).filter((m) => m.type === 'user_prompt').at(-1)?.body.text).toBe('resumed')
})

test('only the newest activity stays queued for delivery', () => {
  const { w } = typing()
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: { file_path: '/x/a.ts' } })
  w.activity({ session_id: 's2', cwd: '/x', tool_name: 'Bash', tool_input: {} })
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Edit', tool_input: { file_path: '/x/b.ts' } })
  const activities = out(w).filter((m) => m.type === 'activity')
  expect(activities.map((m) => m.body.tool)).toEqual(['Bash', 'Edit'])
})

const turns = (w: Watcher) => out(w).filter((m) => m.type === 'turn').map((m) => m.body.working)

test('turn tracks the real active set and waits for the relay capability', async () => {
  const { w } = typing()
  w.relayProtocol = 4
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: { file_path: '/x/a.ts' } })
  expect(turns(w)).toEqual([true])
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Bash', tool_input: {} })
  expect(turns(w)).toEqual([true]) // already active: no duplicate

  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(turns(w)).toEqual([true, false])

  w.receive(msg('interrupt', {}))
  await settle()
  expect(turns(w)).toEqual([true, false]) // already idle

  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: {} })
  expect(turns(w)).toEqual([true, false, true])

  w.receive(msg('interrupt', {}))
  await settle()
  expect(turns(w)).toEqual([true, false, true, false])

  w.end('s1', 'test')
  expect(turns(w)).toEqual([true, false, true, false])
})

test('turn stays silent until the relay advertises protocol 4', async () => {
  const { w } = typing()
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'before the handshake' })
  expect(turns(w)).toEqual([])
  w.relayProtocol = 4
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(turns(w)).toEqual([false]) // the next transition corrects the fallback
})

test('a phone-typed prompt reports the turn before the early return', async () => {
  const { w } = typing()
  w.relayProtocol = 4
  w.receive(msg('prompt', { text: 'from the phone' }))
  await settle()
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'from the phone' })
  expect(turns(w)).toEqual([true])
})

test('a permission request starts the turn; stop ends it', async () => {
  const { w } = typing()
  w.relayProtocol = 4
  void w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} })
  expect(turns(w)).toEqual([true])
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(turns(w)).toEqual([true, false])
})

test('sync records the relay capability and reports already-active sessions', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const machine = mk()
  const { w } = typing()
  w.active.add('s1') // a turn began before the handshake
  w.sessionStart({ session_id: 's2', cwd: '/y', keys: '/tmp/k2.sock' }) // live but idle
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const b = await req.json()
      seen.push(b)
      // A later poll must not ack the handshake's turn rows out of the outbox before the test reads them.
      if (seen.length > 1) await Bun.sleep(50)
      return Response.json({
        acked: seen.length === 1 ? b.outbox.map((m: Msg) => m.id) : [],
        inbox: [], cursor: 0, phones: [], relay_protocol: 4,
      })
    },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
  while (w.relayProtocol !== 4 || turns(w).length < 2) await Bun.sleep(5)
  server.stop(true)
  expect(w.relayProtocol).toBe(4)
  expect(turns(w)).toContain(true) // s1 was active
  expect(turns(w)).toContain(false) // s2 clears any stale working state
})

test('a new session in the same terminal ends the old one and fails its queued messages', async () => {
  const { w, sent } = typing({ away: false })
  w.receive(msg('prompt', { text: 'for the old session' }))
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'laptop prompt' })
  w.sessionStart({ session_id: 's2', cwd: '/x', keys: '/tmp/k.sock' }) // `/resume` in the same terminal
  await settle()
  expect(sent).toEqual([])
  expect(out(w).find((m) => m.type === 'session_end')).toMatchObject({ session_id: 's1', body: { reason: 'replaced' } })
  expect(out(w).find((m) => m.type === 'delivery_failed').body.ids).toHaveLength(1)
  const old = w.db.query('select keys from sessions where id = ?').get('s1') as any
  expect(old.keys).toBeNull() // nothing more will be typed into the switched terminal
})

test('status maps a session keys socket to its tmux target', () => {
  const panes = [
    { pane: '%1', pid: 100, target: 'perch:0.0' },
    { pane: '%2', pid: 200, target: 'perch:1.0' },
  ]
  expect(matchTmuxTarget('/home/u/.perch/keys/200.sock', panes)).toBe('perch:1.0')
  expect(matchTmuxTarget('/home/u/.perch/keys/999.sock', panes)).toBeNull()
  expect(matchTmuxTarget(null, panes)).toBeNull()
})

test('status reports tmux availability without spawning a subprocess', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.tmux = null
  expect(w.status().tmux_available).toBe(false)

  // The plain payload (the hook liveness path) must answer from state alone.
  let calls = 0
  w.tmux = {
    hasSession: () => (calls++, false),
    ensureSession: () => (calls++, null),
    newWindow: () => (calls++, null),
    panePid: () => (calls++, null),
    killPane: () => { calls++ },
    listPanes: () => (calls++, []),
  } as any
  expect(w.status().tmux_available).toBe(true)
  expect(calls).toBe(0)
  // The opt-in target lookup is the only path allowed to touch tmux.
  expect(w.status({ tmux: true }).tmux_available).toBe(true)
  expect(calls).toBe(1)
})

test('status lists each session agent alongside its folder', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.tmux = null
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.sessionStart({ session_id: 's2', cwd: '/y', keys: '/tmp/k2.sock' })
  const rows = w.status().sessions as any[]
  expect(rows.find((r) => r.id === 's1')).toMatchObject({ agent: 'codex', cwd: '/x' })
  // An agent-less start defaults to Claude exactly as the session row does.
  expect(rows.find((r) => r.id === 's2')).toMatchObject({ agent: 'claude', cwd: '/y' })
})

test('status adds a tmux target to matching sessions and omits it otherwise', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.tmux = null
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/home/u/.perch/keys/200.sock' })
  w.sessionStart({ session_id: 's2', cwd: '/x', keys: '/home/u/.perch/keys/999.sock' })
  const rows = () => w.status({ tmux: true }).sessions as any[]

  // Without tmux the payload is unchanged: no field, and the keys socket stays internal.
  expect(rows().find((r) => r.id === 's1')).not.toHaveProperty('tmux')
  expect(rows().every((r) => !('keys' in r))).toBe(true)

  w.tmux = { listPanes: () => [{ pane: '%2', pid: 200, target: 'perch:1.0' }] } as any
  expect(rows().find((r) => r.id === 's1').tmux).toBe('perch:1.0')
  expect(rows().find((r) => r.id === 's2')).not.toHaveProperty('tmux')
  expect(rows().every((r) => !('keys' in r))).toBe(true)
})

test('status lists tmux panes only when the caller opts in', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  let calls = 0
  w.tmux = {
    listPanes: () => {
      calls++
      return [{ pane: '%2', pid: 200, target: 'perch:1.0' }]
    },
  } as any
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/home/u/.perch/keys/200.sock' })

  // The default payload (the hook liveness path) must never spawn tmux.
  expect((w.status().sessions as any[]).find((r) => r.id === 's1')).not.toHaveProperty('tmux')
  expect(calls).toBe(0)

  // The route enriches only when the caller asks for it.
  const sock = join(mkdtempSync(join(tmpdir(), 'perch-status-')), 'watcher.sock')
  const server = serve(w, sock)
  try {
    const plain = await (await fetch('http://perch/status', { unix: sock })).json() as any
    expect(plain.sessions.find((r: any) => r.id === 's1')).not.toHaveProperty('tmux')
    expect(calls).toBe(0)
    const rich = await (await fetch('http://perch/status?tmux=1', { unix: sock })).json() as any
    expect(rich.sessions.find((r: any) => r.id === 's1').tmux).toBe('perch:1.0')
    expect(calls).toBe(1)
  } finally { server.stop(true) }
})

test('perch status asks the watcher for tmux targets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-cli-status-'))
  const seen: string[] = []
  const server = Bun.serve({
    unix: join(dir, 'watcher.sock'),
    fetch(req) {
      const url = new URL(req.url)
      seen.push(`${url.pathname}${url.search}`)
      return Response.json({ ok: true })
    },
  })
  try {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'perch.ts'), 'status'], {
      env: { ...process.env, PERCH_HOME: dir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, stdout] = await Promise.all([p.exited, new Response(p.stdout).text()])
    expect(code).toBe(0)
    expect(seen).toEqual(['/status?tmux=1'])
    expect(JSON.parse(stdout)).toEqual({ ok: true })
  } finally {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a phone start runs perch in a tmux window and correlates by pane pid', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  const calls: string[][] = []
  const windows: string[] = []
  const panes = new Map<string, number>()
  let nextPane = 1
  w.tmux = {
    hasSession: () => true,
    ensureSession: () => {},
    newWindow: (_cwd: string, window: string, command: string[]) => {
      windows.push(window)
      calls.push(command)
      const pane = `%${nextPane}`
      panes.set(pane, 4242)
      nextPane++
      return pane
    },
    panePid: (pane: string) => panes.get(pane) ?? null,
    killPane: () => {},
    listPanes: () => [],
  } as any
  const result = w.spawnSession('claude', '/work', 'ref1', 'hello', 'demo-api')
  expect(windows[0]).toBe('demo-api') // the session name names the window, not the ref
  expect(calls[0][0]).toBe('env')
  // The pane inherits the tmux server's environment, so the prefix carries the watcher's state
  // root and PATH before the start-specific values.
  expect(calls[0]).toContain(`PERCH_HOME=${w.perchHome}`)
  expect(calls[0]).toContain(`PATH=${process.env.PATH}`)
  expect(calls[0].indexOf(`PERCH_HOME=${w.perchHome}`))
    .toBeLessThan(calls[0].indexOf('PERCH_START_REF=ref1'))
  expect(calls[0]).toContain('PERCH_START_REF=ref1')
  expect(calls[0]).toContain('PERCH_START_PROMPT=hello')
  expect(result.pid).toBe(4242)
  expect(result.keysSock).toBe(join(w.perchHome, 'keys', '4242.sock'))
})

test('a cold tmux start reuses the session window instead of launching twice', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const cwd = mkdtempSync(join(tmpdir(), 'perch-start-'))
  try {
    const commands: string[][] = []
    const windows: string[] = []
    w.tmux = {
      hasSession: () => false,
      ensureSession: (_cwd: string, window: string, command: string[]) => {
        windows.push(window)
        commands.push(command)
        return '%1'
      },
      newWindow: () => { throw new Error('a second window must not be opened') },
      panePid: (pane: string) => (pane === '%1' ? 4243 : null),
      killPane: () => {},
      listPanes: () => [],
    } as any
    // An inert agent keeps the failure mode (a fallback detached launch) side-effect free.
    const result = w.spawnSession('inert' as any, cwd, 'ref3', 'hi')
    expect(windows).toEqual(['ref3']) // without a session name the ref names the window
    expect(commands).toHaveLength(1)
    expect(commands[0]).toContain('PERCH_START_PROMPT=hi')
    expect(result.pid).toBe(4243)
    expect(result.keysSock).toBe(join(w.perchHome, 'keys', '4243.sock'))
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a missing tmux falls back to the detached launcher', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const cwd = mkdtempSync(join(tmpdir(), 'perch-start-'))
  try {
    w.tmux = null
    // An unknown agent makes the launcher print usage and exit instead of starting a real agent.
    const pty = w.spawnSession('inert' as any, cwd, 'ref2', '')
    expect(pty.pid).toBeGreaterThan(0)
    expect(pty.keysSock).toBe(join(w.perchHome, 'keys', `${pty.pid}.sock`))
    pty.kill()
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a missing tmux is reported once, not on every phone start', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const cwd = mkdtempSync(join(tmpdir(), 'perch-start-'))
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: any[]) => { errors.push(args.map(String).join(' ')) })
  try {
    w.tmux = null
    // An unknown agent makes each fallback launcher print usage and exit instead of starting one.
    w.spawnSession('inert' as any, cwd, 'ref-missing-a', '').kill()
    w.spawnSession('inert' as any, cwd, 'ref-missing-b', '').kill()
    const notes = errors.filter((e) => e.includes('tmux not found'))
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('detached launchers')
  } finally {
    spy.mockRestore()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('a failed tmux step logs its reason before falling back, once per ref', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.tmuxFallbackLogMs = 60_000
  const cwd = mkdtempSync(join(tmpdir(), 'perch-start-'))
  const tmux = {
    lastError: 'no server running on /tmp/tmux-501/default',
    hasSession: () => false,
    ensureSession: () => null,
    newWindow: () => null,
    panePid: () => null,
    killPane: () => {},
    listPanes: () => [],
  }
  w.tmux = tmux as any
  const errors: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...args: any[]) => { errors.push(args.map(String).join(' ')) })
  try {
    // Each failure falls back to a detached launcher; the inert agent exits immediately.
    w.spawnSession('inert' as any, cwd, 'ref-fail', '').kill()
    w.spawnSession('inert' as any, cwd, 'ref-fail', '').kill()
    w.spawnSession('inert' as any, cwd, 'ref-fail-other', '').kill()
    const reasons = errors.filter((e) => e.includes('tmux fallback'))
    expect(reasons).toHaveLength(2) // one for ref-fail, one for the other ref
    expect(reasons[0]).toContain('ref-fail:')
    expect(reasons[0]).toContain('no server running')
    expect(reasons[1]).toContain('ref-fail-other:')
  } finally {
    spy.mockRestore()
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('startup reconcile ends dead sessions and old sessions sharing a live terminal', () => {
  const w = new Watcher(':memory:', { home: HOME })
  const live = `/tmp/perch-live-${crypto.randomUUID()}` // no pid suffix, so only existence is checked
  writeFileSync(live, '')
  w.sessionStart({ session_id: 'dead', cwd: '/x', keys: '/tmp/perch-socket-that-does-not-exist' })
  w.sessionStart({ session_id: 'old', cwd: '/x', keys: live })
  w.db.run(`update sessions set updated = '2020-01-01T00:00:00.000Z' where id = 'old'`)
  w.sessionStart({ session_id: 'new', cwd: '/x', keys: live }) // resumed later in the same terminal
  w.reconcile()
  expect(out(w).filter((m) => m.type === 'session_end').map((m) => m.session_id).sort()).toEqual(['dead', 'old'])
  expect((w.db.query('select keys from sessions where id = ?').get('new') as any).keys).toBe(live)
})

// A launcher keys socket is named after the launcher pid. Tests use this process's own pid (and
// its real lstart) for live cases, and a pid beyond any real one for dead ones.
const deadPid = 2_147_483_646
const anchorRow = (w: Watcher, id: string) =>
  w.db.query('select ended, anchor_pid, anchor_started from sessions where id = ?').get(id) as
    { ended: number; anchor_pid: number | null; anchor_started: string | null }

test('a CLI session records its launcher process start time as the anchor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    const keys = join(dir, `${process.pid}.sock`)
    writeFileSync(keys, '')
    const w = new Watcher(':memory:', { home: HOME })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    expect(anchorRow(w, 's1')).toMatchObject({
      anchor_pid: process.pid,
      anchor_started: processStartTime(process.pid),
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// `ps` localizes lstart (for example a French locale prints a different weekday/month spelling),
// and anchors are compared as strings later, possibly under a different locale.
test('processStartTime asks ps for a locale-stable start time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-ps-'))
  const seen = join(dir, 'locale')
  const fake = join(dir, 'ps')
  writeFileSync(fake, `#!/bin/sh\necho "$LC_ALL" > "${seen}"\necho "Mon Jan  1 00:00:00 2001"\n`)
  chmodSync(fake, 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir}:${previous ?? ''}`
  try {
    expect(processStartTime(4242)).toBe('Mon Jan  1 00:00:00 2001')
    expect(readFileSync(seen, 'utf8').trim()).toBe('C')
  } finally {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcile keeps a CLI session whose anchor start time still matches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    const keys = join(dir, `${process.pid}.sock`)
    writeFileSync(keys, '')
    const w = new Watcher(':memory:', { home: HOME })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    w.db.run('update sessions set anchor_pid = ?, anchor_started = ? where id = ?',
      [process.pid, processStartTime(process.pid), 's1'])
    w.reconcile()
    expect(anchorRow(w, 's1').ended).toBe(0)
    expect(out(w).map((m) => m.type)).not.toContain('session_end')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a CLI session with a stale pid anchor is ended on reconcile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    // The pid is this live test process, so kill(pid, 0) alone would call the row alive; only the
    // recorded lstart shows the socket belonged to a process that once had the same pid.
    const keys = join(dir, `${process.pid}.sock`)
    writeFileSync(keys, '')
    const w = new Watcher(':memory:', { home: HOME })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    w.db.run("update sessions set anchor_pid = ?, anchor_started = 'Mon Jan  1 00:00:00 2001' where id = 's1'",
      [process.pid])
    w.reconcile()
    expect(anchorRow(w, 's1').ended).toBe(1)
    expect(out(w).find((m) => m.type === 'session_end')?.body).toMatchObject({ reason: 'launcher_gone' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('reconcile ends a CLI session whose socket is gone even when its pid is alive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    const keys = join(dir, `${process.pid}.sock`) // never written
    const w = new Watcher(':memory:', { home: HOME })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    expect(anchorRow(w, 's1').anchor_pid).toBe(process.pid)
    w.reconcile()
    expect(anchorRow(w, 's1').ended).toBe(1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('reconcile falls back to the pid check when a row has no matching anchor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    const deadKeys = join(dir, `${deadPid}.sock`)
    const liveKeys = join(dir, `${process.pid}.sock`)
    writeFileSync(deadKeys, '')
    writeFileSync(liveKeys, '')
    const w = new Watcher(':memory:', { home: HOME })
    w.sessionStart({ session_id: 'dead', cwd: '/x', keys: deadKeys })
    w.sessionStart({ session_id: 'live', cwd: '/x', keys: liveKeys })
    // One row's anchor names a different pid; the other has no anchor at all.
    w.db.run("update sessions set anchor_pid = 123, anchor_started = 'Mon Jan  1 00:00:00 2001' where id = 'dead'")
    w.db.run('update sessions set anchor_pid = null, anchor_started = null where id = ?', ['live'])
    w.reconcile()
    expect(anchorRow(w, 'dead').ended).toBe(1)
    expect(anchorRow(w, 'live').ended).toBe(0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a hook-provided anchor is not replaced by a launcher pid anchor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-anchor-'))
  try {
    const keys = join(dir, `${process.pid}.sock`)
    writeFileSync(keys, '')
    const w = new Watcher(':memory:', { home: HOME })
    // Desktop anchors come from the hook's app walk and must win over the launcher socket pid.
    w.sessionStart({
      session_id: 'desk', cwd: '/x', keys, agent: 'codex', agent_desktop: true,
      anchor: { pid: 4242, started: 'Sun Dec 20 01:00:00 2026' },
    })
    expect(anchorRow(w, 'desk')).toMatchObject({
      anchor_pid: 4242,
      anchor_started: 'Sun Dec 20 01:00:00 2026',
    })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ending a session removes a dead launcher\'s keys and composer sockets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-clean-'))
  try {
    const keys = join(dir, 'keys', `${deadPid}.sock`)
    const composer = join(dir, 'keys', `${deadPid}.composer.sock`)
    mkdirSync(dirname(keys))
    writeFileSync(keys, '')
    writeFileSync(composer, '')
    const w = new Watcher(':memory:', { home: dir, perchHome: dir })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    expect((w.db.query('select composer from sessions where id = ?').get('s1') as { composer: string | null }).composer)
      .toBe(composer)
    w.end('s1', 'test')
    expect(existsSync(keys)).toBe(false)
    expect(existsSync(composer)).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ending a replaced session keeps a live launcher\'s sockets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-clean-'))
  try {
    // `/resume` in a `perch claude` terminal: the same live launcher socket now serves a new
    // session id. Ending the old row must not unlink the socket the terminal still uses.
    const keys = join(dir, 'keys', `${process.pid}.sock`)
    const composer = join(dir, 'keys', `${process.pid}.composer.sock`)
    mkdirSync(dirname(keys))
    writeFileSync(keys, '')
    writeFileSync(composer, '')
    const w = new Watcher(':memory:', { home: dir, perchHome: dir })
    w.sessionStart({ session_id: 'old', cwd: '/x', keys })
    w.sessionStart({ session_id: 'new', cwd: '/x', keys })
    expect((w.db.query('select ended from sessions where id = ?').get('old') as { ended: number }).ended).toBe(1)
    expect(existsSync(keys)).toBe(true)
    expect(existsSync(composer)).toBe(true)
    expect((w.db.query('select keys from sessions where id = ?').get('new') as any).keys).toBe(keys)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ending a session removes sockets whose pid now belongs to a different process', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-clean-'))
  try {
    // The pid is live, but its recorded start time proves the socket came from an earlier process
    // that once had this pid, so the socket is stale and may be removed.
    const keys = join(dir, 'keys', `${process.pid}.sock`)
    mkdirSync(dirname(keys))
    writeFileSync(keys, '')
    const w = new Watcher(':memory:', { home: dir, perchHome: dir })
    w.sessionStart({ session_id: 's1', cwd: '/x', keys })
    w.db.run("update sessions set anchor_started = 'Mon Jan  1 00:00:00 2001' where id = 's1'")
    w.end('s1', 'launcher_gone')
    expect(existsSync(keys)).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ending a session never removes a stale socket outside the Perch keys directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-clean-'))
  try {
    // Both sockets are stale (their launcher pid is gone), so only the exact-directory check
    // keeps them; the sibling `keys-other` directory would pass a plain path-prefix comparison.
    const outside = join(dir, 'outside', `${deadPid}.sock`)
    const siblingKeys = join(dir, 'keys-other', `${deadPid}.sock`)
    const siblingComposer = join(dir, 'keys-other', `${deadPid}.composer.sock`)
    mkdirSync(dirname(outside))
    mkdirSync(dirname(siblingKeys))
    writeFileSync(outside, '')
    writeFileSync(siblingKeys, '')
    writeFileSync(siblingComposer, '')
    const w = new Watcher(':memory:', { home: dir, perchHome: dir })
    w.sessionStart({ session_id: 'outside', cwd: '/x', keys: outside })
    w.sessionStart({ session_id: 'sibling', cwd: '/x', keys: siblingKeys })
    expect((w.db.query('select composer from sessions where id = ?').get('sibling') as { composer: string | null }).composer)
      .toBe(siblingComposer)
    w.end('outside', 'launcher_gone')
    w.end('sibling', 'launcher_gone')
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(siblingKeys)).toBe(true)
    expect(existsSync(siblingComposer)).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('SessionEnd ends the session; an ended session ignores a repeated end', () => {
  const { w } = typing({ away: false })
  expect(w.endFromHook({ session_id: 's1', reason: 'prompt_input_exit', keys: '/tmp/k.sock' })).toBe(true)
  expect(w.endFromHook({ session_id: 's1', reason: 'other', keys: '/tmp/k.sock' })).toBe(false) // already ended
  expect(out(w).filter((m) => m.type === 'session_end')).toHaveLength(1)
  expect((w.db.query('select keys from sessions where id = ?').get('s1') as any).keys).toBeNull()
})

test('SessionEnd from another terminal cannot end a live session', () => {
  const { w } = typing({ away: false })
  expect(w.endFromHook({ session_id: 's1', reason: 'other', keys: '/tmp/other.sock' })).toBe(false)
  expect(w.endFromHook({ session_id: 's1', reason: 'other', keys: null })).toBe(false)
  expect((w.db.query('select keys from sessions where id = ?').get('s1') as any).keys).toBe('/tmp/k.sock')
  expect(out(w).filter((m) => m.type === 'session_end')).toEqual([])
})

test('a decision for an AskUserQuestion request reaches the hook with the answers', async () => {
  const { w } = typing()
  const pending = w.permission({ session_id: 's1', tool_name: 'AskUserQuestion', tool_input: QUESTIONS })
  const req = out(w).find((m) => m.type === 'needs_attention')
  w.receive(msg('decision', { request_id: req.body.request_id, behavior: 'allow', answers: { 'Which DB?': 'SQLite' } }))
  expect((await pending)?.updatedInput).toEqual({ ...QUESTIONS, answers: { 'Which DB?': 'SQLite' } })
})

test('direct addresses are classified by network and never include public or loopback hosts', async () => {
  const { directAddrs } = await import('../src/watcher')
  expect(directAddrs({
    en0: [{ address: '192.168.1.24', family: 'IPv4', internal: false }],
    utun3: [{ address: '100.120.43.88', family: 'IPv4', internal: false }],
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth1: [{ address: '8.8.8.8', family: 'IPv4', internal: false }],
  } as any)).toEqual([
    { host: '192.168.1.24', network: 'lan' },
    { host: '100.120.43.88', network: 'tailscale' },
  ])
})

test('sync advertises the direct port and addresses, and null when disabled', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const key = new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const { w } = typing()
  w.db.run('delete from outbox')
  w.set('phones', JSON.stringify([{ name: 'iPhone', pubkey: key.pub }]))
  w.addresses = () => [{ host: '192.168.1.24', network: 'lan' }]
  w.directPort = 8789
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) { seen.push(await req.json()); return Response.json({ acked: [], inbox: [], cursor: 0, phones: [] }) },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't', machine: 'mac' }, key)
  while (seen.length < 1) await Bun.sleep(5)
  expect(seen[0].direct).toEqual({ port: 8789, addrs: expect.any(Array) })
  w.directPort = undefined
  w.onOutbox() // cut the in-flight long-poll so the next request carries direct: null
  while (seen.length < 2) await Bun.sleep(5)
  expect(seen[1].direct).toBeNull()
  server.stop(true)
})

test('text between tool calls reaches the phone once, the final reply once', async () => {
  const { appendFileSync, mkdtempSync } = await import('node:fs')
  const t = `${mkdtempSync('/tmp/perch-t-')}/t.jsonl`
  const line = (type: string, content: any, extra = {}) => appendFileSync(t, JSON.stringify({ type, message: { content }, ...extra }) + '\n')
  line('assistant', [{ type: 'text', text: 'old history' }])
  const { w } = typing()
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', transcript: t })
  line('user', 'do it')
  line('assistant', [{ type: 'text', text: 'Let me look first.' }])
  line('assistant', [{ type: 'tool_use', name: 'Read', input: {} }])
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Read', tool_input: {}, transcript: t })
  line('assistant', [{ type: 'text', text: 'subagent' }], { isSidechain: true })
  line('assistant', [{ type: 'text', text: 'Found it, fixing.' }])
  await w.stop({ session_id: 's1', cwd: '/x', text: 'Done.', transcript: t }) // final not written yet
  line('assistant', [{ type: 'text', text: 'Done.' }])
  w.userPrompt({ session_id: 's1', cwd: '/x', text: 'next', transcript: t })
  const replies = out(w).filter((m) => m.type === 'agent_reply').map((m) => [m.body.text, !!m.body.partial])
  expect(replies).toEqual([['Let me look first.', true], ['Found it, fixing.', true], ['Done.', false]])
})

test('prompts wait out a plan dialog and flush when it closes', async () => {
  const { w, sent } = typing()
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'ExitPlanMode', tool_input: {}, keys: '/tmp/k.sock' })
  w.receive(msg('prompt', { text: 'held' }))
  await settle()
  const state = () => (w.db.query(`select state from inbox where type = 'prompt'`).get() as any).state
  expect(sent).toEqual([]) // the dialog would swallow a pasted prompt
  expect(state()).toBe('queued')
  // The dialog closed and an ordinary tool runs: queued input is safe again.
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'Bash', tool_input: {}, keys: '/tmp/k.sock' })
  await settle()
  expect(sent).toEqual([PASTE('held'), '\r'])
  expect(state()).toBe('delivered')
})

test('a question picker holds prompts until the turn ends', async () => {
  const { w, sent } = typing()
  w.activity({ session_id: 's1', cwd: '/x', tool_name: 'AskUserQuestion', tool_input: {}, keys: '/tmp/k.sock' })
  w.receive(msg('prompt', { text: 'later' }))
  await settle()
  expect(sent).toEqual([])
  await w.stop({ session_id: 's1', cwd: '/x', text: '', keys: '/tmp/k.sock' })
  expect(sent).toEqual([PASTE('later'), '\r'])
})

test('sync stores the relay cursor token and device id, then sends them back', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const machine = new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
  const w = new Watcher(':memory:', { home: HOME })
  w.clientUpdate = { available: true, latest: 'abc12345', checked: 1 }
  const seen: any[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      seen.push(await req.json())
      if (seen.length === 1) return Response.json({ acked: [], inbox: [], cursor: 5, phones: [], cursor_token: 'r:d:5', device_id: 'dev_abc' })
      await Bun.sleep(50)
      return Response.json({ acked: [], inbox: [], cursor: 5, phones: [] })
    },
  })
  w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
  while (seen.length < 2) await Bun.sleep(5)
  server.stop(true)
  expect(seen[0].protocol).toBe(PROTOCOL)
  expect(seen[0].update).toEqual({ available: true, latest: 'abc12345', checked: 1 })
  expect(seen[0].cursor_token).toBeUndefined()
  expect(seen[1].cursor_token).toBe('r:d:5')
  expect(seen[1].after).toBe(5)
  expect(w.machineId).toBe('dev_abc')
  expect(w.get('device_id')).toBe('dev_abc')
  expect(w.get('cursor_token')).toBe('r:d:5')
})

test('a polled approval survives a watcher restart and returns the decision', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'perch-perms-')), 'perch.db')
  const w = new Watcher(path, { home: HOME })
  w.permWaitMs = 5
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock' })
  w.receive(msg('presence', { away: true }, null as any))
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, request_id: 'req-1',
  })).toMatchObject({ request_id: 'req-1', status: 'pending' })
  expect(out(w).filter((m) => m.type === 'needs_attention')).toHaveLength(1)

  // A restart opens the same DB: the pending row is reused, not duplicated.
  const w2 = new Watcher(path, { home: HOME })
  w2.permWaitMs = 5
  expect(await w2.startPermission({
    session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, request_id: 'req-1',
  })).toMatchObject({ request_id: 'req-1', status: 'pending' })
  expect((w2.db.query('select count(*) n from pending_perms').get() as any).n).toBe(1)
  expect(out(w2).filter((m) => m.type === 'needs_attention')).toHaveLength(1)

  w2.receive(msg('decision', { request_id: 'req-1', behavior: 'allow' }))
  expect((await w2.startPermission({
    session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, request_id: 'req-1',
  })).decision).toEqual({ behavior: 'allow' })
})

test('a decision wakes a held poll immediately', async () => {
  const { w } = typing()
  w.permWaitMs = 5000
  const waiting = w.startPermission({ session_id: 's1', tool_name: 'Bash', tool_input: {}, request_id: 'req-2' })
  await Bun.sleep(5)
  w.receive(msg('decision', { request_id: 'req-2', behavior: 'allow' }))
  expect((await waiting).decision).toEqual({ behavior: 'allow' })
})

test('a polled request expires when its hook stops asking, and stays expired', async () => {
  const { w } = typing()
  w.permWaitMs = 5
  await w.startPermission({ session_id: 's1', tool_name: 'Bash', tool_input: {}, request_id: 'req-3' })
  w.db.run('update pending_perms set last_poll = ? where id = ?', [Date.now() - 200_000, 'req-3'])
  w.expireStalePermissions()
  expect(out(w).find((m) => m.type === 'request_expired')?.body).toEqual({ request_id: 'req-3' })
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Bash', tool_input: {}, request_id: 'req-3',
  })).toMatchObject({ status: 'expired' })
  expect(out(w).filter((m) => m.type === 'needs_attention')).toHaveLength(1)
})

test('release hands a polled approval back to the terminal', async () => {
  const { w } = typing()
  w.permWaitMs = 5
  await w.startPermission({ session_id: 's1', tool_name: 'Bash', tool_input: {}, request_id: 'req-4' })
  w.releasePermissions()
  expect(out(w).find((m) => m.type === 'request_expired')?.body).toEqual({ request_id: 'req-4' })
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Bash', tool_input: {}, request_id: 'req-4',
  })).toMatchObject({ status: 'expired' })
})

test('a prompt sent while an approval is pending waits for the turn to end', async () => {
  const { w, sent } = typing()
  w.permWaitMs = 5000
  const waiting = w.startPermission({
    session_id: 's1', tool_name: 'AskUserQuestion', tool_input: {}, request_id: 'req-5',
  })
  await Bun.sleep(5)
  w.receive(msg('prompt', { text: 'try again' }))
  await settle()
  expect(sent).toEqual([]) // the open dialog owns the input; the message is queued

  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(await waiting).toMatchObject({ request_id: 'req-5', status: 'expired' })
  await settle()
  expect(sent).toEqual([PASTE('try again'), '\r'])
})

test('a terminal answer closes the phone card as answered and resumes typing', async () => {
  const { w, sent } = typing()
  w.permWaitMs = 5000
  const waiting = w.startPermission({
    session_id: 's1', tool_name: 'AskUserQuestion', tool_input: {}, request_id: 'req-8',
  })
  await Bun.sleep(5)
  w.receive(msg('prompt', { text: 'next' }))
  await settle()
  expect(sent).toEqual([]) // the open dialog owns the input; the message is queued

  // Claude Code applied the answer typed in the terminal. Its orphaned PermissionRequest hook
  // still polls, but the tool completing settles the card and frees the queue.
  w.answeredAtLaptop({ session_id: 's1', tool_name: 'AskUserQuestion', keys: '/tmp/k.sock' })
  expect(await waiting).toMatchObject({ request_id: 'req-8', status: 'expired' })
  expect(out(w).find((m) => m.type === 'request_expired')?.body)
    .toEqual({ request_id: 'req-8', answered: true, tool_name: 'AskUserQuestion' })
  await settle()
  expect(sent).toEqual([PASTE('next'), '\r'])

  // A late phone tap is refused instead of being recorded as an answer nobody used.
  w.receive(msg('decision', { request_id: 'req-8', behavior: 'allow' }))
  await settle()
  expect(out(w).find((m) => m.type === 'decision_result')?.body).toMatchObject({ ok: false })
})

test('a turn end expires a leftover approval so later prompts are typed', async () => {
  const { w, sent } = typing()
  w.permWaitMs = 5000
  const waiting = w.startPermission({
    session_id: 's1', tool_name: 'AskUserQuestion', tool_input: {}, request_id: 'req-6',
  })
  await Bun.sleep(5)
  await w.stop({ session_id: 's1', cwd: '/x', text: 'done' })
  expect(await waiting).toMatchObject({ request_id: 'req-6', status: 'expired' })
  expect(out(w).find((m) => m.type === 'request_expired')?.body).toEqual({ request_id: 'req-6' })

  // The stale row must not swallow the next prompt as a denial of the old question.
  w.receive(msg('prompt', { text: 'try again' }))
  await settle()
  expect(sent).toEqual([PASTE('try again'), '\r'])
})

test('a successful interrupt expires a leftover approval', async () => {
  const { w } = typing()
  w.permWaitMs = 5000
  const waiting = w.startPermission({
    session_id: 's1', tool_name: 'AskUserQuestion', tool_input: {}, request_id: 'req-7',
  })
  await Bun.sleep(5)
  w.receive(msg('interrupt', {}))
  await Bun.sleep(20)
  expect(await waiting).toMatchObject({ request_id: 'req-7', status: 'expired' })
  expect(out(w).find((m) => m.type === 'request_expired')?.body).toEqual({ request_id: 'req-7' })
})

test('an update request is refused outside a git checkout', async () => {
  const { w } = typing()
  w.updateDir = mkdtempSync(join(tmpdir(), 'perch-update-'))
  w.receive(msg('update', {}))
  await settle()
  const result = out(w).find((m) => m.type === 'update_result')
  expect(result?.body).toMatchObject({ ok: false })
  expect(String(result?.body.error)).toContain('not a git checkout')
})

// A fake checkout: `dir/.git` exists, and the remote has one commit the checkout lacks.
const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-update-'))
  mkdirSync(join(dir, '.git'))
  return dir
}
const fakeRemote = (w: Watcher, calls: string[][], remote = 'bbbb2222') => {
  w.git = async (args) => {
    calls.push(args)
    if (args[0] === 'fetch') return { code: 0, out: '' }
    if (args[0] === 'rev-parse') return { code: 0, out: `${args[1] === 'HEAD' ? 'aaaa1111' : remote}\n` }
    if (args[0] === 'merge-base') return { code: 0, out: '' }
    return { code: 1, out: '' }
  }
}
const noRestart = (w: Watcher) => {
  let restarts = 0
  w.restart = () => { restarts++ }
  return () => restarts
}

test('a check-only update reports the remote without pulling', async () => {
  const { w } = typing()
  w.updateDir = checkout()
  const calls: string[][] = []
  fakeRemote(w, calls)
  const restarts = noRestart(w)
  const id = crypto.randomUUID()
  w.receive({ ...msg('update', { check: true }), id })
  await Bun.sleep(20)
  const result = out(w).find((m) => m.type === 'update_result')
  expect(result?.body).toEqual({
    ref: id, ok: true, check: true, available: true, latest: 'bbbb2222', checked: expect.any(Number),
  })
  expect(w.clientUpdate).toMatchObject({ available: true, latest: 'bbbb2222' })
  expect(JSON.parse(w.get('client_update')!)).toMatchObject({ available: true, latest: 'bbbb2222' })
  expect(w.get('last_update')).toBeUndefined()
  expect(calls.some((c) => c[0] === 'pull')).toBe(false)
  expect(restarts()).toBe(0)
  expect(calls.map((c) => c[0])).toContain('fetch')
})

test('repeated update checks are throttled', async () => {
  const { w } = typing()
  w.updateDir = checkout()
  const calls: string[][] = []
  fakeRemote(w, calls)
  w.receive(msg('update', { check: true }))
  w.receive(msg('update', { check: true }))
  await Bun.sleep(20)
  expect(calls.filter((c) => c[0] === 'fetch')).toHaveLength(1)
  expect(out(w).filter((m) => m.type === 'update_result')).toHaveLength(1)
  // The throttle expires, so a later chat entry checks again.
  w.lastUpdateCheck = Date.now() - 5_001
  w.receive(msg('update', { check: true }))
  await Bun.sleep(20)
  expect(calls.filter((c) => c[0] === 'fetch')).toHaveLength(2)
})

test('a failed check replies with an error and keeps the last snapshot', async () => {
  const { w } = typing()
  w.updateDir = checkout()
  w.git = async (args) => ({ code: args[0] === 'fetch' ? 1 : 0, out: '' })
  w.receive(msg('update', { check: true }))
  await Bun.sleep(20)
  const result = out(w).find((m) => m.type === 'update_result')
  expect(result?.body).toMatchObject({ ok: false, check: true })
  expect(String(result?.body.error)).toContain('update check failed')
  expect(w.clientUpdate).toBeNull()

  w.updateDir = mkdtempSync(join(tmpdir(), 'perch-update-'))
  w.lastUpdateCheck = 0
  w.receive(msg('update', { check: true }))
  await Bun.sleep(20)
  const missing = out(w).filter((m) => m.type === 'update_result').pop()
  expect(missing?.body).toMatchObject({ ok: false, check: true })
  expect(String(missing?.body.error)).toContain('not a git checkout')
})

test('a real update still pulls and restarts', async () => {
  const { w } = typing()
  w.perchHome = mkdtempSync(join(tmpdir(), 'perch-update-home-'))
  w.updateDir = checkout()
  const pulls: string[][] = []
  let head = 'aaaa1111'
  w.git = async (args) => {
    if (args[0] === 'rev-parse') return { code: 0, out: `${head}\n`, err: '' }
    if (args[0] === 'pull') {
      pulls.push(args)
      head = 'bbbb2222'
      return { code: 0, out: '', err: '' }
    }
    return { code: 0, out: '', err: '' }
  }
  const restarts = noRestart(w)
  w.receive(msg('update', {}))
  expect(await waitFor(() => out(w).some((m) => m.type === 'update_result'))).toBe(true)
  const result = out(w).find((m) => m.type === 'update_result')
  expect(result?.body).toMatchObject({ ok: true })
  expect(result?.body.check).toBeUndefined()
  expect(pulls).toEqual([['pull', '--ff-only']])
  expect(w.get('last_update')).toBeTruthy()
  expect(restarts()).toBe(1)
})

test('the update check follows the checkout branch', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.updateDir = checkout()
  const fetched: string[] = []
  w.git = (async (args: string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { code: 0, out: 'beta\n', err: '' }
    if (args[0] === 'fetch') { fetched.push(args.join(' ')); return { code: 0, out: '', err: '' } }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { code: 0, out: '1111111\n', err: '' }
    if (args[0] === 'rev-parse' && args[1] === 'origin/beta') return { code: 0, out: '2222222\n', err: '' }
    if (args[0] === 'merge-base') return { code: 0, out: '', err: '' }
    return { code: 0, out: '', err: '' }
  }) as any
  const update = await w.checkForUpdate()
  expect(fetched[0]).toContain('refs/heads/beta:refs/remotes/origin/beta')
  expect(update?.available).toBe(true)
})

test('a copied install reports an unknown channel', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.updateDir = mkdtempSync(join(tmpdir(), 'perch-copy-'))
  expect(w.channel()).toBe('unknown')
})

test('an update check leaves a shallow install pullable', async () => {
  const run = (cwd: string, ...args: string[]) => {
    const p = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
    if (p.exitCode !== 0) throw new Error(`${args.join(' ')}: ${p.stderr.toString()}`)
    return p.stdout.toString().trim()
  }
  const dir = mkdtempSync(join(tmpdir(), 'perch-shallow-update-'))
  const origin = join(dir, 'origin.git')
  const seed = join(dir, 'seed')
  run(dir, 'init', '--bare', '-q', origin)
  run(dir, 'init', '-q', seed)
  run(seed, 'config', 'user.email', 't@t'); run(seed, 'config', 'user.name', 't')
  writeFileSync(join(seed, 'a.txt'), 'one\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'one')
  run(seed, 'branch', '-M', 'main'); run(seed, 'remote', 'add', 'origin', origin)
  run(seed, 'push', '-q', 'origin', 'main')

  // The installer's checkout: a shallow, single-branch clone.
  const w = new Watcher(':memory:', { home: HOME })
  w.updateDir = join(dir, 'clone')
  run(dir, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, w.updateDir)
  writeFileSync(join(seed, 'a.txt'), 'two\n')
  run(seed, 'commit', '-qam', 'two'); run(seed, 'push', '-q', 'origin', 'main')

  expect((await w.checkForUpdate())?.available).toBe(true)
  // A shallow check fetch must not graft the new tip: `perch update` still fast-forwards.
  run(w.updateDir, 'pull', '--ff-only', '-q')
  expect(run(w.updateDir, 'rev-parse', 'HEAD')).toBe(run(origin, 'rev-parse', 'main'))
})

test('a detached checkout reports no update and an unknown channel', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.updateDir = checkout()
  w.git = (async (args: string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { code: 0, out: 'HEAD\n', err: '' }
    return { code: 0, out: '', err: '' }
  }) as any
  expect(await w.checkForUpdate()).toBeNull()
})

const menuScreen = (version: number, selected = '❯ one', open = true) => ({
  cols: 80,
  rows: 24,
  cursor: { row: 1, col: 2 },
  version,
  appCursor: false,
  menu: open,
  lines: [
    { text: 'Rewind', highlight: false, selected: false },
    { text: selected, highlight: open, selected: open },
  ],
})

test('terminal open returns the launcher screen and holds prompts until a verified close', async () => {
  const { w, sent } = typing()
  w.terminalOpenDelay = 0
  let open = true
  w.screen = async () => menuScreen(1, open ? '❯ one' : '❯ prompt', open)
  w.keys = async (_sock, data) => {
    sent.push(data)
    if (data === '\x1b') open = false
    return true
  }
  w.receive(msg('terminal', { action: 'open' }, 's1', 'open-1'))
  await Bun.sleep(20)
  const screen = out(w).find((m) => m.type === 'terminal_screen')
  expect(screen?.body).toMatchObject({ ref: 'open-1', action: 'open', version: 1, lines: menuScreen(1).lines })
  expect(w.terminalActive.has('s1')).toBe(true)

  w.receive(msg('prompt', { text: 'should wait' }))
  await Bun.sleep(20)
  expect(sent).toEqual([])

  w.receive(msg('terminal', { action: 'close', menu: true }))
  await Bun.sleep(800) // the close waits 650 ms before re-reading the screen
  expect(sent[0]).toBe('\x1b')
  expect(sent.some((k) => k.includes('should wait'))).toBe(true)
  expect(w.terminalActive.has('s1')).toBe(false)
  const closed = out(w).filter((m) => m.type === 'terminal_screen').pop()
  expect(closed?.body).toMatchObject({ action: 'close', menu: false })
})

test('terminal keys types arrows (application cursor aware) and returns the new screen', async () => {
  const { w, sent } = typing()
  w.terminalOpenDelay = 0
  let version = 1
  w.screen = async () => ({ ...menuScreen(version++), appCursor: true })
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  sent.length = 0
  w.receive(msg('keys', { keys: ['down', 'enter'] }))
  await Bun.sleep(200)
  expect(sent).toEqual(['\x1bOB', '\r'])
  const reply = out(w).filter((m) => m.type === 'terminal_screen').pop()
  expect(reply?.body).toMatchObject({ action: 'keys' })
  expect(reply?.body.version).toBeGreaterThan(2)
})

test('stale keys are ignored and close without a menu does not send escape', async () => {
  const { w, sent } = typing()
  w.terminalOpenDelay = 0
  w.screen = async () => menuScreen(1)
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  sent.length = 0
  const stale = { ...msg('keys', { keys: ['enter'] }), ts: new Date(Date.now() - 20_000).toISOString() }
  w.receive(stale)
  await Bun.sleep(30)
  expect(sent).toEqual([])

  w.screen = async () => menuScreen(1, '❯ prompt', false)
  w.receive(msg('terminal', { action: 'close', menu: false }))
  await Bun.sleep(20)
  expect(sent).toEqual([])
  expect(w.terminalActive.has('s1')).toBe(false)
})

test('terminal open without a launcher socket reports an error', async () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: null })
  w.receive(msg('presence', { away: true }, null as any))
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  const reply = out(w).find((m) => m.type === 'terminal_screen')
  expect(String(reply?.body.error)).toContain('no Perch terminal')
  expect(w.terminalActive.has('s1')).toBe(false)
})

test('going home releases the terminal hold', async () => {
  const { w } = typing()
  w.terminalOpenDelay = 0
  w.screen = async () => menuScreen(1)
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  expect(w.terminalActive.has('s1')).toBe(true)
  w.receive(msg('presence', { away: false }, null as any))
  expect(w.terminalActive.has('s1')).toBe(false)
})

test('terminal close always releases; a surviving menu is reported but never retried', async () => {
  const { w, sent } = typing()
  w.terminalOpenDelay = 0
  w.screen = async () => menuScreen(1) // the stub never dismisses
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  sent.length = 0
  w.receive(msg('terminal', { action: 'close', menu: true }))
  await Bun.sleep(700) // one Esc, then a 400 ms screen read
  expect(sent).toEqual(['\x1b']) // never a second Esc: it would reopen /rewind
  expect(w.terminalActive.has('s1')).toBe(false) // the phone is never trapped
  const reply = out(w).filter((m) => m.type === 'terminal_screen').pop()
  expect(reply?.body).toMatchObject({ action: 'close', menu: true })
})

test('a launcher without the menu flag is refused instead of guessing with Esc', async () => {
  const { w, sent } = typing()
  w.terminalOpenDelay = 0
  // A pre-0.5.1 screen: the caret prompt is highlighted, but there is no SGR-only menu flag.
  w.screen = async () => ({ ...menuScreen(1, '❯ prompt', false), menu: undefined }) as any
  w.receive(msg('terminal', { action: 'open' }))
  await Bun.sleep(20)
  expect(w.terminalActive.has('s1')).toBe(false)
  expect(sent).toEqual([])
  const reply = out(w).find((m) => m.type === 'terminal_screen')
  expect(String(reply?.body.error)).toContain('Restart the agent through Perch')
})
