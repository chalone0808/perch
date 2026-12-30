import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  effectiveRoot, readStartConfig, resolveSessionTarget, startAdvertisement, validateSessionName,
  writeStartConfig,
} from '../src/session-start'
import { ensureProjectTrust, setCodexProjectTrust } from '../src/trust'
import { Watcher } from '../src/watcher'

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

describe('session-start config and paths', () => {
  test('validates names and creates <root>/<name> without escaping the root', () => {
    const root = temp('perch-root-')
    try {
      expect(validateSessionName('demo')).toBe('demo')
      expect(() => validateSessionName('../x')).toThrow()
      expect(() => validateSessionName('a/b')).toThrow()
      expect(() => validateSessionName('.')).toThrow()
      const target = resolveSessionTarget(root, 'demo')
      expect(target).toBe(join(realpath(root), 'demo'))
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('rejects a symlink escape and a dangling symlink', () => {
    const root = temp('perch-root-')
    const outside = temp('perch-outside-')
    try {
      symlinkSync(outside, join(root, 'escape'))
      expect(() => resolveSessionTarget(root, 'escape')).toThrow('symbolic link')
      symlinkSync(join(outside, 'does-not-exist'), join(root, 'dangling'))
      expect(() => resolveSessionTarget(root, 'dangling')).toThrow('symbolic link')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  test('per-agent roots override the global root and advertise agents without path labels', () => {
    const home = temp('perch-home-')
    try {
      writeStartConfig(home, {
        enabled: true,
        root: '/tmp/global',
        agents: { codex: '/tmp/codex' },
      })
      const config = readStartConfig(home)
      expect(effectiveRoot(config, 'claude')).toBe('/tmp/global')
      expect(effectiveRoot(config, 'codex')).toBe('/tmp/codex')
      expect(startAdvertisement(config)).toEqual({
        enabled: true, agents: ['claude', 'codex', 'agy'],
      })
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
})

describe('agent trust seeding', () => {
  test('Claude gets the repo/folder trust key and preserves other projects', () => {
    const home = temp('perch-home-')
    const project = temp('perch-project-')
    try {
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { '/keep': { x: 1 } } }))
      const result = ensureProjectTrust('claude', project, home, {})
      expect(result.warnings).toEqual([])
      const data = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))
      expect(data.projects[realpath(project)].hasTrustDialogAccepted).toBe(true)
      expect(data.projects['/keep']).toEqual({ x: 1 })
      // A detached first run would otherwise block on the theme picker.
      expect(data.hasCompletedOnboarding).toBe(true)
      expect(data.theme).toBe('dark')
      // An existing theme is preserved.
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'light' }))
      ensureProjectTrust('claude', project, home, {})
      expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).theme).toBe('light')
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    }
  })

  test('Codex TOML trust is section-scoped and preserves comments', () => {
    const input = '# keep\n[features]\ncodex_hooks = true\n'
    const out = setCodexProjectTrust(input, '/tmp/a"b')
    expect(out).toContain('# keep')
    expect(out).toContain('[projects."/tmp/a\\"b"]')
    expect(out).toContain('trust_level = "trusted"')
  })

  test('Codex TOML trust updates commented and single-quoted headers without duplicating', () => {
    const commented = '[projects."/tmp/demo"] # inline note\ntrust_level = "untrusted"\n'
    const out1 = setCodexProjectTrust(commented, '/tmp/demo')
    expect(out1.match(/\[projects\./g)?.length).toBe(1)
    expect(out1).toContain('trust_level = "trusted"')

    const literal = "[projects.'/tmp/demo']\nfoo = 1\n"
    const out2 = setCodexProjectTrust(literal, '/tmp/demo')
    expect(out2.match(/\[projects\./g)?.length).toBe(1)
    expect(out2).toContain('trust_level = "trusted"')
    expect(out2).toContain('foo = 1')
  })
})

describe('watcher start/end flow', () => {
  test('correlates a detached start with SessionStart and enables phone typing', () => {
    const home = temp('perch-home-')
    const root = temp('perch-root-')
    try {
      writeStartConfig(home, { enabled: true, root, agents: {} })
      const w = new Watcher(':memory:', { home, env: {} })
      w.spawnSession = () => ({
        pid: 4321, keysSock: join(home, 'keys', '4321.sock'), kill() {}, alive: () => true,
      })
      w.receive({
        id: 'm1', type: 'start_session', session_id: null, ts: '',
        body: { ref: 'r1', agent: 'claude', name: 'demo' },
      } as any)
      const target = join(realpath(root), 'demo')
      w.sessionStart({ session_id: 's1', cwd: target, keys: join(home, 'keys', '4321.sock'), agent: 'claude' })
      const result = out(w).find((m) => m.type === 'start_session_result')
      expect(result?.body).toMatchObject({ ref: 'r1', ok: true, session_id: 's1', cwd: target })
      expect((w.db.query('select phone_owned from sessions where id = ?').get('s1') as any).phone_owned).toBe(1)
      w.away = false
      expect(w.canDrive('s1')).toBe(true)
      // Re-firing SessionStart (e.g. /compact) preserves phone_owned.
      w.sessionStart({ session_id: 's1', cwd: target, keys: join(home, 'keys', '4321.sock'), agent: 'claude', source: 'compact' })
      expect((w.db.query('select phone_owned from sessions where id = ?').get('s1') as any).phone_owned).toBe(1)
      expect(w.canDrive('s1')).toBe(true)
      // A start from a different launcher socket is not a continuation.
      w.sessionStart({ session_id: 's1', cwd: target, keys: join(home, 'keys', '9999.sock'), agent: 'claude' })
      expect((w.db.query('select phone_owned from sessions where id = ?').get('s1') as any).phone_owned).toBe(0)
      expect(w.canDrive('s1')).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('codex and agy require a first message and launch with it', () => {
    const home = temp('perch-home-')
    const root = temp('perch-root-')
    try {
      writeStartConfig(home, { enabled: true, root, agents: {} })
      const w = new Watcher(':memory:', { home, env: {} })
      let captured: { agent: string; cwd: string; ref: string; prompt: string; window?: string } | null = null
      w.spawnSession = (agent, cwd, ref, prompt = '', window) => {
        captured = { agent, cwd, ref, prompt, window }
        return { pid: 5555, keysSock: join(home, 'keys', '5555.sock'), kill() {}, alive: () => true }
      }
      w.receive({
        id: 'm1', type: 'start_session', session_id: null, ts: '',
        body: { ref: 'r1', agent: 'codex', name: 'demo' },
      } as any)
      const refused = out(w).find((m) => m.type === 'start_session_result')
      expect(refused?.body).toMatchObject({ ref: 'r1', ok: false })
      expect(String(refused?.body.error)).toContain('first message')
      expect(captured).toBeNull()

      w.receive({
        id: 'm2', type: 'start_session', session_id: null, ts: '',
        body: { ref: 'r2', agent: 'codex', name: 'demo-api', prompt: 'hello codex' },
      } as any)
      expect(captured?.prompt).toBe('hello codex')
      expect(captured?.window).toBe('demo-api') // the validated session name names the tmux window
      const target = join(realpath(root), 'demo-api')
      w.sessionStart({ session_id: 's1', cwd: target, keys: join(home, 'keys', '5555.sock'), agent: 'codex' })
      const pending = out(w).find((m) => m.type === 'start_session_result' && m.body.ref === 'r2')
      expect(pending?.body).toMatchObject({ ok: true, session_id: 's1' })
      // The launcher already used the prompt; it must not be queued and typed a second time.
      const queued = w.db.query('select count(*) n from inbox where session_id = ?').get('s1') as { n: number }
      expect(queued.n).toBe(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('phone End ends a phone-owned session', async () => {
    const home = temp('perch-home-')
    try {
      const w = new Watcher(':memory:', { home, env: {} })
      w.sessionStart({ session_id: 's1', cwd: '/x', keys: null, agent: 'claude' })
      w.db.run('update sessions set phone_owned = 1 where id = ?', ['s1'])
      w.away = false
      await w.endFromPhone('s1', { id: 'e1', type: 'end_session', session_id: 's1', ts: '', body: { ref: 'r1' } } as any)
      expect(out(w).find((m) => m.type === 'end_session_result')?.body).toMatchObject({ ref: 'r1', ok: true })
      expect(out(w).map((m) => m.type)).toContain('session_end')
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('a dead desktop anchor ends after a grace period; an alive one keeps the chat', () => {
    const w = new Watcher(':memory:', { home: HOME, env: {} })
    w.sessionStart({
      session_id: 'desk', cwd: '/x', keys: null, agent: 'antigravity', agent_desktop: true,
      anchor: { pid: 99, started: 'today' },
    })
    // Real activity announces the desktop session, so its end is reported to the phone.
    w.userPrompt({ session_id: 'desk', cwd: '/x', text: 'hello', keys: null, agent: 'antigravity', agent_desktop: true })
    w.anchorAlive = () => true
    w.reconcile()
    expect(out(w).map((m) => m.type)).not.toContain('session_end')

    w.anchorAlive = () => false
    w.reconcile()
    expect(out(w).map((m) => m.type)).not.toContain('session_end')
    w.db.run(`update sessions set anchor_missing_since = ? where id = 'desk'`, [new Date(Date.now() - 130_000).toISOString()])
    w.reconcile()
    const ended = out(w).find((m) => m.type === 'session_end')
    expect(ended?.body.reason).toBe('app_gone')
  })
})

const out = (w: Watcher) => (w.db.query('select json from outbox order by seq').all() as { json: string }[]).map((r) => JSON.parse(r.json))
const HOME = temp('perch-home-')
function realpath(path: string): string { return realpathSync(path) }
