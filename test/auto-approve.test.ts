import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Watcher, type Msg } from '../src/watcher'
import { autoApprovalAllows } from '../src/auto-approve'

// Keep the developer's own agent configuration out of the fixtures.
const HOME = mkdtempSync(join(tmpdir(), 'perch-auto-home-'))
const PHONE = 'P'.repeat(43)
const OTHER = 'Q'.repeat(43)
const msg = (type: string, body: any, session_id = 's1', id = crypto.randomUUID()): Msg =>
  ({ id, type, session_id, body, ts: '' })
const out = (w: Watcher) => (w.db.query('select json from outbox order by seq').all() as { json: string }[])
  .map((r) => JSON.parse(r.json))
const cards = (w: Watcher) => out(w).filter((m) => m.type === 'needs_attention')
const waitFor = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await Bun.sleep(10)
  return cond()
}

// One CLI session with a paired phone. Mirrors the harness in watcher.test.ts.
const setup = ({ away = true, level }: { away?: boolean; level?: string } = {}) => {
  const w = new Watcher(':memory:', { home: HOME })
  const sent: string[] = []
  w.keyDelay = 0
  w.permWaitMs = 20
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.db.run(
    'insert into paired_phones (pubkey, name, token_hash, created) values (?, ?, ?, ?)',
    [PHONE, 'phone', 'token-hash', Date.now()],
  )
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', agent: 'claude' })
  if (away) w.receive(msg('presence', { away: true }, null as any))
  if (level) w.receive(msg('set_auto_approve', { level }, 's1', 'set-level'), PHONE)
  return { w, sent }
}

test('safe is a positive allowlist normalized for case and separators', () => {
  for (const name of [
    'read', 'View', 'GLOB', 'grep', 'ls', 'list', 'search', 'WebFetch', 'websearch',
    'read_file', 'ReadFile', 'list-dir', 'read-many-files', 'readManyFiles',
    'codebase_search', 'codebaseSearch', 'fetch',
  ]) {
    expect(autoApprovalAllows('safe', name)).toBe(true)
  }
  for (const name of [
    'Bash', 'shell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file',
    'replace_file_content', 'run_command', 'execute', 'Task', 'Agent', 'browser_navigate',
    'delete_file', 'remove', 'patch', 'list_directory', '', null, undefined, 'Frobnicate',
  ]) {
    expect(autoApprovalAllows('safe', name)).toBe(false)
  }
})

test('off and all are the two extremes; all answers unknown tools', () => {
  expect(autoApprovalAllows('off', 'Read')).toBe(false)
  expect(autoApprovalAllows('off', 'Bash')).toBe(false)
  expect(autoApprovalAllows('all', 'Read')).toBe(true)
  expect(autoApprovalAllows('all', 'Bash')).toBe(true)
  expect(autoApprovalAllows('all', 'Frobnicate')).toBe(true)
})

test('off never answers: inline and polled approvals still reach the phone', async () => {
  const { w } = setup()
  const pending = w.permission({ session_id: 's1', tool_name: 'Read', tool_input: {} })
  const card = cards(w)[0]
  expect(card).toBeTruthy()
  w.receive(msg('decision', { request_id: card.body.request_id, behavior: 'allow' }))
  expect(await pending).toEqual({ behavior: 'allow' })

  const polled = await w.startPermission({ session_id: 's1', tool_name: 'Read', tool_input: {} })
  expect(polled).toMatchObject({ status: 'pending' })
  expect(cards(w)).toHaveLength(2)
})

test('safe auto-approves reads but still asks for shell, edits and unknown tools', async () => {
  const { w } = setup({ level: 'safe' })
  expect(await w.permission({ session_id: 's1', tool_name: 'Read', tool_input: {} }))
    .toEqual({ behavior: 'allow' })
  expect(await w.permission({ session_id: 's1', tool_name: 'read_file', tool_input: {} }))
    .toEqual({ behavior: 'allow' })
  expect(cards(w)).toHaveLength(0)

  const bash = w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} })
  const edit = await w.startPermission({ session_id: 's1', tool_name: 'Edit', tool_input: {} })
  const unknown = await w.startPermission({ session_id: 's1', tool_name: 'Frobnicate', tool_input: {} })
  expect(edit).toMatchObject({ status: 'pending' })
  expect(unknown).toMatchObject({ status: 'pending' })
  expect(cards(w)).toHaveLength(3)
  const card = cards(w)[0]
  w.receive(msg('decision', { request_id: card.body.request_id, behavior: 'allow' }))
  expect(await bash).toEqual({ behavior: 'allow' })
})

test('all answers inline and polled hook approvals without a card', async () => {
  const { w } = setup({ level: 'all' })
  expect(await w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} }))
    .toEqual({ behavior: 'allow' })
  expect(await w.startPermission({ session_id: 's1', tool_name: 'Edit', tool_input: {} }))
    .toMatchObject({ decision: { behavior: 'allow' } })
  expect(cards(w)).toHaveLength(0)
  // The decided row is a tombstone: a re-poll reuses it instead of asking again.
  const row = w.db.query('select id from pending_perms where session_id = ?').get('s1') as { id: string }
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Edit', tool_input: {}, request_id: row.id,
  })).toMatchObject({ decision: { behavior: 'allow' } })
})

test('all presses the terminal approval key without a card or a decision_result', async () => {
  const { w, sent } = setup({ level: 'all' })
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.receive(msg('set_auto_approve', { level: 'all' }, 'cx', 'set-cx'), PHONE)
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: true,
    lines: [
      { text: 'Yes, proceed', highlight: false, selected: true },
      { text: 'No, continue without running it', highlight: false, selected: false },
    ],
  }) as any

  const before = cards(w).length
  const res = await w.startPermission({ session_id: 'cx', tool_name: 'Bash', tool_input: {}, keys: '/tmp/k.sock' })
  expect(res).toMatchObject({ defer: true })
  expect(await waitFor(() => {
    const row = w.db.query('select decision from pending_perms where session_id = ?').get('cx') as
      { decision: string | null } | null
    return sent.includes('y') && row?.decision != null
  })).toBe(true)
  expect(cards(w)).toHaveLength(before)
  expect(out(w).some((m) => m.type === 'decision_result')).toBe(false)
  // The row is settled for prompt dedupe but is hidden from a late snapshot.
  const row = w.db.query('select auto_approved, decision from pending_perms where session_id = ?').get('cx') as
    { auto_approved: number; decision: string }
  expect(row.auto_approved).toBe(1)
  expect(JSON.parse(row.decision)).toEqual({ behavior: 'allow' })
  w.snapshotTo(OTHER)
  expect(out(w).filter((m) => m.type === 'needs_attention' && m.session_id === 'cx')).toHaveLength(0)
})

test('a terminal automation row is not re-pressed after a watcher restart', async () => {
  const { w, sent } = setup({ level: 'all' })
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  // The prompt drawn after a restart may belong to a different request, or the person may be
  // back at the keyboard. Never press a key from a previous process's automation.
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: true,
    lines: [
      { text: 'Yes, proceed', highlight: false, selected: true },
      { text: 'No, continue without running it', highlight: false, selected: false },
    ],
  }) as any
  w.db.run(
    `insert into pending_perms (id, session_id, tool, input, created, last_poll, terminal, auto_approved)
      values ('resume', 'cx', 'Bash', '{}', ?, ?, 1, 1)`,
    [Date.now(), Date.now()],
  )
  w.recoverPermissions()
  await Bun.sleep(100)
  expect(sent.includes('y')).toBe(false)
  const row = w.db.query('select expired, auto_approved from pending_perms where id = ?').get('resume') as
    { expired: number; auto_approved: number }
  expect(row.expired).toBe(1)
  expect(out(w).some((m) => m.type === 'needs_attention' && m.session_id === 'cx')).toBe(false)
})

test('safe never answers a terminal prompt for a shell tool', async () => {
  const { w, sent } = setup({ level: 'safe' })
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.receive(msg('set_auto_approve', { level: 'safe' }, 'cx', 'set-cx'), PHONE)
  w.screen = async () => ({
    cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: true,
    lines: [
      { text: 'Yes, proceed', highlight: false, selected: true },
      { text: 'No, continue without running it', highlight: false, selected: false },
    ],
  }) as any

  const before = cards(w).length
  await w.startPermission({ session_id: 'cx', tool_name: 'Bash', tool_input: {}, keys: '/tmp/k.sock' })
  expect(cards(w)).toHaveLength(before + 1)
  await Bun.sleep(50)
  expect(sent).toEqual([])
})

test('automation never answers at Home', async () => {
  const { w } = setup({ away: false, level: 'all' })
  expect(await w.permission({ session_id: 's1', tool_name: 'Bash', tool_input: {} })).toBeNull()
  expect(await w.startPermission({ session_id: 's1', tool_name: 'Bash', tool_input: {} }))
    .toEqual({ request_id: null })
  expect(cards(w)).toHaveLength(0)
})

test('only a paired phone may set the level; the result goes only to it', () => {
  const { w } = setup()
  w.receive(msg('set_auto_approve', { level: 'all' }, 's1', 'unpaired'), OTHER)
  expect(w.autoApproveLevel('s1')).toBe('off')
  w.receive(msg('set_auto_approve', { level: 'all' }, 's1', 'anonymous')) // e.g. /inject
  expect(w.autoApproveLevel('s1')).toBe('off')
  expect(out(w).some((m) => m.type === 'auto_approve_result')).toBe(false)

  w.receive(msg('set_auto_approve', { level: 'safe', ref: 'control-ref' }, 's1', 'paired'), PHONE)
  expect(w.autoApproveLevel('s1')).toBe('safe')
  const result = out(w).find((m) => m.type === 'auto_approve_result')
  expect(result.body).toEqual({ ref: 'control-ref', ok: true, level: 'safe', manual: 'app' })
  expect(result.to).toEqual([PHONE])
  // Every phone is told the new level through a full session_start.
  const announced = out(w).filter((m) => m.type === 'session_start').at(-1)
  expect(announced.body.auto_approve).toBe('safe')

  // A relay pairing is not in paired_phones; the relay's own phone list authorizes it.
  const RELAY = 'R'.repeat(43)
  w.set('phones', JSON.stringify([{ name: 'relay-phone', pubkey: RELAY }]))
  w.receive(msg('set_auto_approve', { level: 'off' }, 's1', 'relay'), RELAY)
  expect(w.autoApproveLevel('s1')).toBe('off')
  expect(out(w).filter((m) => m.type === 'auto_approve_result').at(-1).body).toEqual({
    ref: 'relay', ok: true, level: 'off', manual: 'app',
  })
})

test('an invalid level or ended session is refused without changing anything', () => {
  const { w } = setup()
  w.receive(msg('set_auto_approve', { level: 'everything' }, 's1', 'bad'), PHONE)
  expect(w.autoApproveLevel('s1')).toBe('off')
  expect(out(w).find((m) => m.type === 'auto_approve_result').body).toMatchObject({
    ref: 'bad', ok: false, level: 'off', error: 'invalid level',
  })

  w.end('s1', 'test')
  w.receive(msg('set_auto_approve', { level: 'all' }, 's1', 'ended'), PHONE)
  expect(w.autoApproveLevel('s1')).toBe('off')
  expect(out(w).filter((m) => m.type === 'auto_approve_result').at(-1).body).toMatchObject({
    ref: 'ended', ok: false, level: 'off', error: 'session ended',
  })
})

test('the level persists across a watcher restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-auto-db-'))
  const path = join(dir, 'perch.db')
  const first = new Watcher(path, { home: HOME })
  try {
    first.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', agent: 'claude' })
    first.db.run(
      'insert into paired_phones (pubkey, name, token_hash, created) values (?, ?, ?, ?)',
      [PHONE, 'phone', 'token-hash', Date.now()],
    )
    first.receive(msg('set_auto_approve', { level: 'all' }, 's1', 'persist'), PHONE)
    expect(first.autoApproveLevel('s1')).toBe('all')
    // A compact/resume re-fires SessionStart; it must not replace the row with the default.
    first.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock', agent: 'claude' })
    expect(first.autoApproveLevel('s1')).toBe('all')
  } finally {
    first.db.close()
  }
  const second = new Watcher(path, { home: HOME })
  try {
    expect(second.autoApproveLevel('s1')).toBe('all')
  } finally {
    second.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a snapshot and an off re-announcement follow the persisted level', () => {
  const { w } = setup({ level: 'safe' })
  w.snapshotTo(OTHER)
  const snapshot = out(w).filter((m) => m.type === 'session_start' && m.to?.includes(OTHER)).at(-1)
  expect(snapshot.body.auto_approve).toBe('safe')

  w.receive(msg('set_auto_approve', { level: 'off' }, 's1', 'off-again'), PHONE)
  const announced = out(w).filter((m) => m.type === 'session_start').at(-1)
  expect(announced.body).not.toHaveProperty('auto_approve')
})

test('an expired or already-decided request is never overridden by automation', async () => {
  const { w } = setup({ level: 'all' })
  w.db.run(
    `insert into pending_perms (id, session_id, tool, input, created, last_poll, expired)
      values ('expired', 's1', 'Read', '{}', ?, ?, 1)`,
    [Date.now(), Date.now()],
  )
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Read', tool_input: {}, request_id: 'expired',
  })).toEqual({ request_id: 'expired', status: 'expired' })

  w.db.run(
    `insert into pending_perms (id, session_id, tool, input, created, last_poll, decision, decided_at)
      values ('decided', 's1', 'Read', '{}', ?, ?, ?, ?)`,
    [Date.now(), Date.now(), JSON.stringify({ behavior: 'deny' }), Date.now()],
  )
  expect(await w.startPermission({
    session_id: 's1', tool_name: 'Read', tool_input: {}, request_id: 'decided',
  })).toEqual({ request_id: 'decided', decision: { behavior: 'deny' } })
  expect(cards(w)).toHaveLength(0)
})

test('an expired automation change is refused instead of enabling later', () => {
  const { w } = setup()
  expect(w.autoApproveLevel('s1')).toBe('off')
  w.receive(msg('set_auto_approve', { level: 'all', expires_at: Date.now() - 1_000 }, 's1', 'expired'), PHONE)
  expect(w.autoApproveLevel('s1')).toBe('off')
  const result = out(w).filter((m) => m.type === 'auto_approve_result').at(-1)
  expect(result?.body).toMatchObject({ ok: false, error: 'expired' })
})

test('automation falls back to a phone card when the prompt never appears', async () => {
  const { w } = setup({ level: 'all' })
  w.sessionStart({ session_id: 'cx', cwd: '/x', keys: '/tmp/k.sock', agent: 'codex' })
  w.terminalPromptWaitMs = 50
  // No approval overlay ever draws within the automated wait.
  w.screen = async () => ({ cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: false, lines: [] }) as any
  void w.startPermission({ session_id: 'cx', tool_name: 'Bash', tool_input: {}, request_id: 'slow' })
  expect(await waitFor(() => cards(w).some((m: any) => m.body?.request_id === 'slow'))).toBe(true)
  const row = w.db.query('select auto_approved, expired, decision from pending_perms where id = ?').get('slow') as
    { auto_approved: number; expired: number; decision: string | null }
  expect(row.auto_approved).toBe(0)
  expect(row.expired).toBe(0)
  expect(row.decision).toBeNull()
})

test('desktop apps answer their own manual approvals unless the chat opts into the phone', async () => {
  const { w } = setup()
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  // Away and no automation: the app's hook gets no verdict so its own prompt and policy answer.
  expect(await w.startPermission({ session_id: 'desk', tool_name: 'Bash', tool_input: {} }))
    .toMatchObject({ defer: true })
  expect(cards(w)).toHaveLength(0)
  expect(w.db.query('select 1 from pending_perms where session_id = ?').get('desk')).toBeNull()

  // Opting the chat into phone-owned manual approvals gates the next request to the phone.
  w.receive(msg('set_auto_approve', { manual: 'phone' }, 'desk', 'set-desk'), PHONE)
  const waiting = w.startPermission({ session_id: 'desk', tool_name: 'Bash', tool_input: {} })
  expect(await waitFor(() => cards(w).some((m) => m.session_id === 'desk'))).toBe(true)
  const card = cards(w).find((m) => m.session_id === 'desk')
  w.receive(msg('decision', { request_id: card.body.request_id, behavior: 'deny' }, 'desk'), PHONE)
  expect(await waiting).toMatchObject({ decision: { behavior: 'deny' } })
})

test('at Home a desktop app keeps its prompt even when the phone owns manual approvals', async () => {
  const { w } = setup({ away: false })
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.receive(msg('set_auto_approve', { manual: 'phone' }, 'desk', 'set-desk'), PHONE)
  expect(await w.startPermission({ session_id: 'desk', tool_name: 'Bash', tool_input: {} }))
    .toEqual({ request_id: null })
  expect(cards(w)).toHaveLength(0)
})

test('automation still answers a desktop request when the app owns manual approvals', async () => {
  const { w } = setup()
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.receive(msg('set_auto_approve', { level: 'all' }, 'desk', 'set-desk'), PHONE)
  expect(await w.startPermission({ session_id: 'desk', tool_name: 'Bash', tool_input: {} }))
    .toMatchObject({ decision: { behavior: 'allow' } })
  expect(cards(w)).toHaveLength(0)
})

test('the manual-approval owner rides the automation control', () => {
  const { w } = setup()
  w.sessionStart({ session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true })
  w.announce('desk')
  w.receive(msg('set_auto_approve', { manual: 'phone', ref: 'manual-ref' }, 'desk', 'set-manual'), PHONE)
  const result = out(w).filter((m) => m.type === 'auto_approve_result').at(-1)
  expect(result.body).toEqual({ ref: 'manual-ref', ok: true, level: 'off', manual: 'phone' })
  expect(w.manualApprovalsMode('desk')).toBe('phone')
  // Every session_start reflects the owner, so another phone reconciles its toggle.
  expect(out(w).filter((m) => m.type === 'session_start').at(-1).body.manual_approvals).toBe('phone')

  // An unknown owner is refused and the stored choice is kept.
  w.receive(msg('set_auto_approve', { manual: 'everything' }, 'desk', 'bad-manual'), PHONE)
  expect(out(w).filter((m) => m.type === 'auto_approve_result').at(-1).body)
    .toMatchObject({ ok: false, error: 'invalid manual approvals' })
  expect(w.manualApprovalsMode('desk')).toBe('phone')

  // A level-only change from an older phone leaves the owner alone.
  w.receive(msg('set_auto_approve', { level: 'safe' }, 'desk', 'level-only'), PHONE)
  expect(w.autoApproveLevel('desk')).toBe('safe')
  expect(w.manualApprovalsMode('desk')).toBe('phone')
})

test('approval automation is advertised for CLI hooks and the ChatGPT app only', () => {
  const w = new Watcher(':memory:', { home: HOME })
  w.machine = 'm'
  w.db.run(
    'insert into paired_phones (pubkey, name, token_hash, created) values (?, ?, ?, ?)',
    [PHONE, 'phone', 'token-hash', Date.now()],
  )
  const now = new Date().toISOString()
  for (const [id, agent, desktop] of [
    ['cli', 'claude', 0],
    ['desk', 'codex', 1],
    ['ag', 'antigravity', 1],
  ] as const) {
    w.db.run(
      `insert into sessions (id, cwd, keys, composer, updated, agent, agent_desktop, ended, announced)
        values (?, '/x', null, null, ?, ?, ?, 0, 1)`,
      [id, now, agent, desktop],
    )
  }
  w.snapshotTo(PHONE)
  const starts = out(w).filter((m) => m.type === 'session_start')
  const supported = Object.fromEntries(starts.map((m) => [m.session_id, m.body.auto_approve_supported]))
  expect(supported.cli).toBe(true)
  expect(supported.desk).toBe(true)
  expect(supported.ag).toBe(false)
  // Both desktop apps hook their approvals, so both offer the manual-approval owner. A CLI
  // prompt already stays visible and is relayed, so the choice is meaningless there.
  const manual = Object.fromEntries(starts.map((m) => [m.session_id, m.body.manual_approvals_supported]))
  expect(manual.cli).toBe(false)
  expect(manual.desk).toBe(true)
  expect(manual.ag).toBe(true)
})

const desktop = { session_id: 'desk', cwd: '/x', keys: null, agent: 'codex', agent_desktop: true }
const request = { session_id: 'desk', tool_name: 'Bash', tool_input: {}, request_id: 'desktop-request' }
const choosePhone = (w: Watcher, phone: string) =>
  w.receive(msg('set_auto_approve', { manual: 'phone' }, 'desk'), phone)
const answer = (w: Watcher, phone: string | undefined, behavior: 'allow' | 'deny', id = request.request_id) =>
  w.receive(msg('decision', { request_id: id, behavior }, 'desk'), phone)

test('a recorded desktop denial survives a switch to the app before the next poll', async () => {
  const { w } = setup()
  w.sessionStart(desktop)
  choosePhone(w, PHONE)
  expect(await w.startPermission(request)).toMatchObject({ status: 'pending' })
  answer(w, PHONE, 'deny')
  w.receive(msg('set_auto_approve', { manual: 'app' }, 'desk'), PHONE)
  answer(w, PHONE, 'allow') // stale second tap
  expect(await w.startPermission(request)).toMatchObject({ decision: { behavior: 'deny' } })
  expect(await w.startPermission({ ...request, request_id: 'new' })).toMatchObject({ defer: true })
  w.receive(msg('presence', { away: false }))
  expect(await w.startPermission(request)).toMatchObject({ decision: { behavior: 'deny' } })
})

test('desktop ownership targets live cards, snapshots and decisions across both transports', async () => {
  const { w } = setup()
  w.set('phones', JSON.stringify([{ name: 'relay phone', pubkey: OTHER }]))
  w.sessionStart(desktop)
  w.announce('desk')
  choosePhone(w, PHONE)
  w.sessionStart(desktop) // a resumed session retains ownership
  const role = (phone: string) => out(w).filter(m =>
    m.type === 'session_start' && m.session_id === 'desk' && m.to?.includes(phone),
  ).at(-1)?.body.manual_approvals
  expect(role(PHONE)).toBe('phone')
  expect(role(OTHER)).toBe('other')
  expect(await w.startPermission(request)).toMatchObject({ status: 'pending' })
  expect(cards(w)[0].to).toEqual([PHONE])
  w.snapshotTo(OTHER)
  expect(cards(w)).toHaveLength(1)
  expect(role(OTHER)).toBe('other')
  w.snapshotTo(PHONE)
  expect(cards(w)).toHaveLength(2)
  expect(cards(w)[1]).toMatchObject({ to: [PHONE], snapshot: true })
  choosePhone(w, OTHER)
  expect(role(PHONE)).toBe('other')
  expect(role(OTHER)).toBe('phone')
  answer(w, OTHER, 'allow')
  answer(w, undefined, 'allow')
  expect(await w.startPermission(request)).toMatchObject({ status: 'pending' })
  answer(w, PHONE, 'deny')
  expect(await w.startPermission(request)).toMatchObject({ decision: { behavior: 'deny' } })
  const next = w.startPermission({ ...request, request_id: 'next' })
  expect(cards(w).at(-1).to).toEqual([OTHER])
  answer(w, OTHER, 'allow', 'next')
  expect(await next).toMatchObject({ decision: { behavior: 'allow' } })
})

test('legacy blocking desktop hooks use the selected phone and release on unpair', async () => {
  const { w } = setup()
  w.set('phones', JSON.stringify([{ name: 'relay phone', pubkey: OTHER }]))
  w.sessionStart(desktop)
  choosePhone(w, PHONE)
  const blocking = w.permission(request)
  const card = cards(w)[0]
  expect(card.to).toEqual([PHONE])
  w.snapshotTo(OTHER)
  expect(cards(w)).toHaveLength(1)
  answer(w, OTHER, 'allow', card.body.request_id)
  expect(w.perms.has(card.body.request_id)).toBe(true)
  const waiting = w.startPermission(request)
  expect(w.revokeByPubkey(PHONE)).toBe(true)
  expect(await blocking).toBeNull()
  expect(await waiting).toMatchObject({ status: 'expired' })
  expect(w.manualApprovalsMode('desk')).toBe('app')
  expect(await w.startPermission({ ...request, request_id: 'new' })).toMatchObject({ defer: true })
})

test('upgrading a shared setting closes old cards, preserves denials and resets relay-only phones', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-approval-upgrade-'))
  const path = join(dir, 'perch.db')
  const w = new Watcher(path, { home: HOME })
  w.permWaitMs = 5
  w.set('phones', JSON.stringify([{ name: 'one', pubkey: PHONE }]))
  w.receive(msg('presence', { away: true }))
  w.sessionStart(desktop)
  w.announce('desk')
  choosePhone(w, PHONE)
  await w.startPermission(request)
  const decided = { ...request, request_id: 'decided' }
  await w.startPermission(decided)
  answer(w, PHONE, 'deny', 'decided')
  // Recreate the old schema and its broadcast cards before restarting.
  w.db.exec(`
    alter table sessions add column manual_approvals integer not null default 0;
    update sessions set manual_approvals = 1;
    alter table sessions drop column manual_owner;
    alter table pending_perms drop column owner;
    update outbox set json = json_remove(json, '$.to');
  `)
  w.db.close()
  const upgraded = new Watcher(path, { home: HOME, hasRelayConfig: true, machine: 'Mac' })
  try {
    upgraded.recoverPermissions()
    expect(cards(upgraded)).toHaveLength(0)
    const events = out(upgraded)
    expect(events.filter(m => m.type === 'request_expired').map(m => m.body.request_id)).toEqual([request.request_id])
    const start = events.filter(m => m.type === 'session_start').at(-1)
    expect(start.body.machine).toBe('Mac')
    expect(start.body.manual_approvals).toBeUndefined()
    expect(await upgraded.startPermission(request)).toMatchObject({ status: 'expired' })
    expect(await upgraded.startPermission(decided)).toMatchObject({ decision: { behavior: 'deny' } })
    expect(await upgraded.startPermission({ ...request, request_id: 'new' })).toMatchObject({ defer: true })
  } finally {
    upgraded.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a pending approval preserves its original phone across restart and mode changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-approval-owner-'))
  const path = join(dir, 'perch.db')
  const w = new Watcher(path, { home: HOME })
  w.permWaitMs = 5
  w.set('phones', JSON.stringify([{ name: 'one', pubkey: PHONE }, { name: 'two', pubkey: OTHER }]))
  w.receive(msg('presence', { away: true }))
  w.sessionStart(desktop)
  choosePhone(w, PHONE)
  expect(await w.startPermission(request)).toMatchObject({ status: 'pending' })
  choosePhone(w, OTHER)
  w.db.close()
  const restarted = new Watcher(path, { home: HOME })
  try {
    restarted.recoverPermissions()
    expect(restarted.manualApprovalsMode('desk', OTHER)).toBe('phone')
    restarted.snapshotTo(OTHER)
    expect(cards(restarted)).toHaveLength(1)
    answer(restarted, OTHER, 'allow')
    answer(restarted, PHONE, 'deny')
    expect(await restarted.startPermission(request)).toMatchObject({ decision: { behavior: 'deny' } })
  } finally {
    restarted.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
