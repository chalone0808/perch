import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agyAdapter,
  antigravityAdapter,
  antigravityHooksPath,
  claudeAdapter,
  codexAdapter,
  codexHooksHint,
  codexHooksPath,
  getAdapter,
  resolveCodexQueueBin,
  resetCodexQueueCache,
  resolveHookAdapter,
  shellQuote,
} from '../src/adapters'
import {
  antigravityConfigPath,
  antigravitySidecarInstalled,
  installAntigravitySidecar,
  sendAntigravityPrompt,
  uninstallAntigravitySidecar,
} from '../src/antigravity-sidecar'
import { Watcher } from '../src/watcher'

const hookScriptPath = new URL('../src/hook.ts', import.meta.url).pathname

describe('adapter registry', () => {
  test('resolves known adapters and defaults legacy hooks to claude', () => {
    expect(getAdapter('claude')?.id).toBe('claude')
    expect(getAdapter('codex')?.id).toBe('codex')
    expect(getAdapter('agy')?.id).toBe('agy')
    expect(getAdapter('antigravity')?.id).toBe('antigravity')
    expect(getAdapter('unknown')).toBeNull()

    expect(resolveHookAdapter(undefined, {}).id).toBe('claude')
    expect(resolveHookAdapter(undefined, { PERCH_AGENT: 'codex' }).id).toBe('codex')
    expect(resolveHookAdapter('antigravity', { PERCH_AGENT: 'claude' }).id).toBe('antigravity')
    expect(claudeAdapter.inlineShellPrefixes).toEqual(['!'])
    expect(codexAdapter.inlineShellPrefixes).toEqual(['!'])
    expect(agyAdapter.inlineShellPrefixes).toEqual(['!'])
    expect(antigravityAdapter.inlineShellPrefixes).toEqual([])
    expect(claudeAdapter.inlineShellAcceptance).toBe('transcript')
    expect(codexAdapter.inlineShellAcceptance).toBe('typed')
    expect(agyAdapter.promptAcceptance).toBe('hook')
    expect(antigravityAdapter.promptAcceptance).toBe('hook')
    expect(claudeAdapter.promptAcceptance).toBeUndefined()
    expect(shellQuote('/tmp/a"b$c`d')).toBe('"/tmp/a\\"b\\$c\\`d"')
  })
})

describe('claude adapter', () => {
  test('preserves Claude Code hook schema and PermissionRequest output', () => {
    const cfg = claudeAdapter.buildHookConfig({
      bunPath: '/usr/local/bin/bun',
      hookScriptPath: '/opt/perch/hook.ts',
      permissionTimeout: 3600,
    }) as any
    expect(cfg.hooks.SessionStart[0].hooks[0].command).toBe('"/usr/local/bin/bun" "/opt/perch/hook.ts" --adapter claude start')
    expect(cfg.hooks.PermissionRequest[0].hooks[0].timeout).toBe(3600)
    expect(cfg.hooks.PostToolUse[0].matcher).toBe('AskUserQuestion|ExitPlanMode')

    const norm = claudeAdapter.normalizeHook({
      event: 'start',
      raw: { session_id: 's-1', cwd: '/repo', transcript_path: '/t.jsonl', source: 'startup' },
      env: { PERCH_KEYS: '/tmp/k.sock', PERCH_AGENT: 'claude' },
    })
    expect(norm?.perchEvent).toBe('start')
    expect(norm?.payload).toMatchObject({
      session_id: 's-1',
      cwd: '/repo',
      keys: '/tmp/k.sock',
      agent: 'claude',
      agent_desktop: false,
    })

    const out = claudeAdapter.formatPermissionOutput(
      { behavior: 'allow' },
      { event: 'permission', raw: {}, env: {} },
    )
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    })
  })
})

describe('codex adapter', () => {
  test('merges and uninstalls ~/.codex/hooks.json non-destructively', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-codex-'))
    try {
      const hooksFile = codexHooksPath(home, {})
      mkdirSync(join(home, '.codex'), { recursive: true })
      writeFileSync(hooksFile, JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
          Legacy: { keep: true },
        },
      }, null, 2))

      const res1 = codexAdapter.installHooks!({
        homeDir: home,
        perchHome: join(home, '.perch'),
        bunPath: '/opt/bun',
        hookScriptPath: '/opt/hook.ts',
        permissionTimeout: 600,
        env: {},
      })
      expect(res1.changed).toBe(true)
      const installed = JSON.parse(readFileSync(hooksFile, 'utf8'))
      expect(installed.hooks.PreToolUse).toHaveLength(2)
      expect(installed.hooks.PreToolUse[0].hooks[0].command).toBe('echo user-hook')
      expect(installed.hooks.PreToolUse[1].hooks[0].command).toContain('--adapter codex tool')
      expect(installed.hooks.PermissionRequest[0].hooks[0].timeout).toBe(600)
      expect(installed.hooks.SessionEnd[0].hooks[0].timeout).toBe(3)
      expect(installed.hooks.PostToolUse[0].hooks[0].command).toContain('--adapter codex result')

      // Idempotent second install
      const res2 = codexAdapter.installHooks!({
        homeDir: home,
        perchHome: join(home, '.perch'),
        bunPath: '/opt/bun',
        hookScriptPath: '/opt/hook.ts',
        permissionTimeout: 600,
        env: {},
      })
      expect(res2.changed).toBe(false)

      // Uninstall preserves user hook
      const un = codexAdapter.uninstallHooks!({ homeDir: home, perchHome: join(home, '.perch'), env: {} })
      expect(un.removed).toBe(true)
      const after = JSON.parse(readFileSync(hooksFile, 'utf8'))
      expect(after.hooks.PreToolUse).toHaveLength(1)
      expect(after.hooks.PreToolUse[0].hooks[0].command).toBe('echo user-hook')
      expect(after.hooks.Legacy).toEqual({ keep: true })
      expect(after.hooks.SessionStart).toBeUndefined()
      expect(after.hooks.PostToolUse).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('honors a custom CODEX_HOME without touching ~/.codex', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-codex-env-'))
    try {
      const custom = join(home, 'custom-codex')
      const env = { CODEX_HOME: custom }
      expect(codexHooksPath(home, env)).toBe(join(custom, 'hooks.json'))
      codexAdapter.installHooks!({
        homeDir: home,
        perchHome: join(home, '.perch'),
        bunPath: '/opt/bun',
        hookScriptPath: '/opt/hook.ts',
        permissionTimeout: 60,
        env,
      })
      expect(existsSync(join(custom, 'hooks.json'))).toBe(true)
      expect(existsSync(join(home, '.codex', 'hooks.json'))).toBe(false)
      expect(codexAdapter.uninstallHooks!({ homeDir: home, perchHome: join(home, '.perch'), env }).removed).toBe(true)
      expect(existsSync(join(home, '.codex'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('detects CLI vs Desktop and formats allow/block decisions', () => {
    const cli = codexAdapter.normalizeHook({
      event: 'start',
      raw: { session_id: 'cx-1', cwd: '/proj' },
      env: { PERCH_KEYS: '/tmp/keys.sock', PERCH_AGENT: 'codex', PERCH_AGENT_DESKTOP: '0' },
    })
    expect(cli?.payload.agent).toBe('codex')
    expect(cli?.payload.agent_desktop).toBe(false)
    expect(cli?.payload.keys).toBe('/tmp/keys.sock')

    const desktop = codexAdapter.normalizeHook({
      event: 'start',
      raw: { thread_id: 'cx-desk-1', cwd: '/proj' },
      env: {},
    })
    expect(desktop?.payload.session_id).toBe('cx-desk-1')
    expect(desktop?.payload.agent).toBe('codex')
    expect(desktop?.payload.agent_desktop).toBe(true)
    expect(desktop?.payload.keys).toBeNull()

    expect(codexAdapter.formatPermissionOutput({ behavior: 'allow' }, { event: 'permission', raw: {}, env: {} }))
      .toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    expect(codexAdapter.formatPermissionOutput({ behavior: 'deny', message: 'nope' }, { event: 'permission', raw: {}, env: {} }))
      .toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'nope' } } })
    expect(codexAdapter.formatPermissionOutput({ behavior: 'deny' }, { event: 'permission', raw: {}, env: {} }))
      .toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'Denied from phone' } } })
    // Reserved fields fail Codex's hook closed, so they must never be forwarded.
    expect(codexAdapter.formatPermissionOutput(
      { behavior: 'allow', updatedInput: { command: 'other' }, updatedPermissions: [] },
      { event: 'permission', raw: {}, env: {} },
    )).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    expect(codexAdapter.formatPermissionOutput(null, { event: 'permission', raw: {}, env: {} }))
      .toBeNull()
    expect(codexAdapter.normalizeHook({
      event: 'stop',
      raw: { session_id: 'cx-1', cwd: '/proj', last_assistant_message: 'done' },
      env: { PERCH_AGENT_DESKTOP: '0' },
    })?.defaultOutput).toEqual({})
  })

  test('preserves the turn id and drops an internal prediction fork', () => {
    const start = codexAdapter.normalizeHook({
      event: 'start',
      raw: { session_id: 'cx-1', cwd: '/proj', source: 'startup', turn_id: 'turn-1' },
      env: { PERCH_AGENT_DESKTOP: '1' },
    })
    expect(start?.payload.turn_id).toBe('turn-1')

    const stop = codexAdapter.normalizeHook({
      event: 'stop',
      raw: { thread_id: 'cx-1', cwd: '/proj', turnId: 'turn-2', last_assistant_message: 'done' },
      env: { PERCH_AGENT_DESKTOP: '1' },
    })
    expect(stop?.payload.turn_id).toBe('turn-2')

    // The temporary fork has no persisted transcript and must never surface as a chat or turn.
    expect(codexAdapter.normalizeHook({
      event: 'start',
      raw: { session_id: 'fork-1', cwd: '/proj', source: 'fork', transcript_path: null },
      env: { PERCH_AGENT_DESKTOP: '1' },
    })).toBeNull()
    expect(codexAdapter.normalizeHook({
      event: 'stop',
      raw: { session_id: 'fork-1', cwd: '/proj', source: 'fork', transcript_path: null, turn_id: 'fork-turn' },
      env: {},
    })).toBeNull()
    // Tool/approval hooks from a temporary prediction fork must not reach attention or activity.
    expect(codexAdapter.normalizeHook({
      event: 'tool',
      raw: { session_id: 'fork-1', cwd: '/proj', source: 'fork', transcript_path: null, tool_name: 'Bash', tool_input: {} },
      env: { PERCH_AGENT_DESKTOP: '1' },
    })).toBeNull()
    // Its prompt is still filtered by the existing app-generated-prompt path, but a CLI fork-like
    // source is not dropped solely because it lacks a transcript.
    expect(codexAdapter.normalizeHook({
      event: 'start',
      raw: { session_id: 'cli-1', cwd: '/proj', source: 'fork', transcript_path: null },
      env: { PERCH_KEYS: '/tmp/k.sock', PERCH_AGENT_DESKTOP: '0' },
    })?.perchEvent).toBe('start')
  })
})

describe('codex hooks feature hint', () => {
  test('warns when config.toml does not enable codex_hooks', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-codex-config-'))
    try {
      mkdirSync(join(home, '.codex'), { recursive: true })
      const config = join(home, '.codex', 'config.toml')
      writeFileSync(config, '[features]\n')
      expect(codexHooksHint(home, {})).toContain('codex_hooks = true')
      writeFileSync(config, '[features]\ncodex_hooks = true\n')
      expect(codexHooksHint(home, {})).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('antigravity & agy adapters', () => {
  test('agy approval relay reads the numbered menu instead of assuming positions', () => {
    const screen = (lines: string[]) => ({ lines })
    expect(agyAdapter.approvalVisible!(screen([
      'Allow creation of this file?',
      '> 1. Yes, allow creation',
      '  2. Yes, and always allow non-workspace access',
      '  3. No, deny creation',
      '  ↑/↓ Navigate · f full diff',
    ]))).toBe(true)
    // Approve takes the one-time option, never the "always allow" variant.
    expect(agyAdapter.approvalKeyFromScreen!(screen([
      '> 1. Yes, allow creation',
      '  2. Yes, and always allow non-workspace access',
      '  3. No, deny creation',
    ]), 'approve')).toBe('1')
    expect(agyAdapter.approvalKeyFromScreen!(screen([
      '> 1. Yes, allow creation',
      '  2. Yes, and always allow non-workspace access',
      '  3. No, deny creation',
    ]), 'deny')).toBe('3')
    // A hook-triggered one-time prompt can offer fewer options; numbering is still read.
    expect(agyAdapter.approvalKeyFromScreen!(screen([
      'Run this command?',
      '  1. Allow once',
      '  2. Deny',
    ]), 'approve')).toBe('1')
    expect(agyAdapter.approvalKeyFromScreen!(screen([
      'Run this command?',
      '  1. Allow once',
      '  2. Deny',
    ]), 'deny')).toBe('2')
    expect(agyAdapter.approvalVisible!(screen(['$ echo hi']))).toBe(false)
  })

  test('merges and uninstalls only the "perch" key in ~/.gemini/config/hooks.json', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-agy-'))
    try {
      const hooksFile = antigravityHooksPath(home)
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
      writeFileSync(hooksFile, JSON.stringify({
        'lint-checker': {
          PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: './lint.sh' }] }],
        },
      }, null, 2))

      const res = agyAdapter.installHooks!({
        homeDir: home,
        perchHome: join(home, '.perch'),
        bunPath: '/opt/bun',
        hookScriptPath: '/opt/hook.ts',
        permissionTimeout: 600,
      })
      expect(res.changed).toBe(true)
      const installed = JSON.parse(readFileSync(hooksFile, 'utf8'))
      expect(installed['lint-checker']).toBeDefined()
      expect(installed.perch.enabled).toBe(true)
      expect(installed.perch.SessionStart[0].command).toContain('--adapter antigravity start')
      expect(installed.perch.PreToolUse[0].matcher).toBe('*')
      expect(installed.perch.PostToolUse[0].hooks[0].command).toContain('--adapter antigravity result')

      const un = antigravityAdapter.uninstallHooks!({ homeDir: home, perchHome: join(home, '.perch') })
      expect(un.removed).toBe(true)
      const after = JSON.parse(readFileSync(hooksFile, 'utf8'))
      expect(after['lint-checker']).toBeDefined()
      expect(after.perch).toBeUndefined()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('normalizes camelCase payloads, detects agy vs antigravity, deduplicates PreInvocation, and gates mutating tools', () => {
    const cliStart = agyAdapter.normalizeHook({
      event: 'start',
      raw: {
        conversationId: 'conv-1',
        cwd: '/work/app',
        transcriptPath: '/Users/me/.gemini/antigravity-cli/transcript.jsonl',
      },
      env: { PERCH_KEYS: '/tmp/agy.sock', PERCH_AGENT: 'agy' },
    })
    expect(cliStart?.payload).toMatchObject({
      session_id: 'conv-1',
      cwd: '/work/app',
      agent: 'agy',
      agent_desktop: false,
      keys: '/tmp/agy.sock',
    })

    const ideStart = antigravityAdapter.normalizeHook({
      event: 'start',
      raw: {
        conversationId: 'conv-ide-1',
        workspacePaths: ['/work/ide-app'],
        transcriptPath: '/Users/me/.gemini/antigravity-ide/transcript.jsonl',
      },
      env: {},
    })
    expect(ideStart?.payload).toMatchObject({
      session_id: 'conv-ide-1',
      cwd: '/work/ide-app',
      agent: 'antigravity',
      agent_desktop: true,
      keys: null,
    })

    // PreInvocation: only invocationNum <= 1 emits /hook/prompt
    const firstInv = antigravityAdapter.normalizeHook({
      event: 'prompt',
      raw: { conversationId: 'conv-1', cwd: '/work', lastUserInput: 'fix tests', invocationNum: 1 },
      env: {},
    })
    expect(firstInv?.perchEvent).toBe('prompt')
    expect(firstInv?.payload.text).toBe('fix tests')

    const secondInv = antigravityAdapter.normalizeHook({
      event: 'prompt',
      raw: { conversationId: 'conv-1', cwd: '/work', lastUserInput: 'fix tests', invocationNum: 2 },
      env: {},
    })
    expect(secondInv?.perchEvent).toBe('noop')
    expect(secondInv?.defaultOutput).toEqual({})

    // Protojson can encode invocationNum as a string.
    const secondInvString = antigravityAdapter.normalizeHook({
      event: 'prompt',
      raw: { conversationId: 'conv-1', cwd: '/work', lastUserInput: 'fix tests', invocationNum: '2' },
      env: {},
    })
    expect(secondInvString?.perchEvent).toBe('noop')

    // PreToolUse: mutating tool gates permission, read-only tool does not
    const runCmd = agyAdapter.normalizeHook({
      event: 'tool',
      raw: {
        conversationId: 'conv-1',
        cwd: '/work',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'bun test' } },
      },
      env: {},
    })
    expect(runCmd?.alsoCheckPermission).toBe(true)
    expect(runCmd?.payload.tool_name).toBe('run_command')
    expect(runCmd?.payload.tool_input).toEqual({ CommandLine: 'bun test' })

    const readTool = agyAdapter.normalizeHook({
      event: 'tool',
      raw: {
        conversationId: 'conv-1',
        cwd: '/work',
        toolCall: { id: 't2', name: 'read_file', args: { Path: '/a.ts' } },
      },
      env: {},
    })
    expect(readTool?.alsoCheckPermission).toBe(false)

    // Unknown, MCP, and orchestration tools are gated (fail closed)
    for (const name of ['call_mcp_tool', 'mcp_github_create_issue', 'manage_subagents', 'schedule', 'ask_question', 'unknown_tool']) {
      const gated = agyAdapter.normalizeHook({
        event: 'tool',
        raw: { conversationId: 'conv-1', cwd: '/work', toolCall: { id: 't3', name, args: {} } },
        env: {},
      })
      expect(gated?.alsoCheckPermission).toBe(true)
    }

    // Permission formatting
    expect(readTool?.defaultOutput).toEqual({ decision: 'allow' })
    expect(antigravityAdapter.formatPermissionOutput({ behavior: 'allow' }, { event: 'tool', raw: {}, env: {} }))
      .toEqual({ decision: 'auto_approve' })
    expect(antigravityAdapter.formatPermissionOutput({ behavior: 'deny', message: 'no' }, { event: 'tool', raw: {}, env: {} }))
      .toEqual({ decision: 'deny', reason: 'no' })
    expect(antigravityAdapter.formatPermissionOutput(null, { event: 'tool', raw: {}, env: {} }))
      .toEqual({ decision: 'ask' })
  })

  test('leftover agy hooks stay inert outside a Perch launch', () => {
    const raw = {
      conversationId: 'conv-leftover',
      cwd: '/work/app',
      transcriptPath: '/Users/me/.gemini/antigravity-cli/transcript.jsonl',
      toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf build' } },
    }
    // No keys socket: a plain `agy` run keeps its own permission mode (including
    // --dangerously-skip-permissions) instead of being gated by the global hooks. It must be a
    // noop with no output, not null (null makes hook.ts emit its fail-closed `ask`).
    const leftover = agyAdapter.normalizeHook({ event: 'tool', raw, env: {} })
    expect(leftover?.perchEvent).toBe('noop')
    expect(leftover?.defaultOutput).toBeUndefined()
    expect(agyAdapter.normalizeHook({ event: 'start', raw, env: {} })?.perchEvent).toBe('noop')
    // The same payload under `perch agy` still gates.
    expect(agyAdapter.normalizeHook({ event: 'tool', raw, env: { PERCH_KEYS: '/tmp/agy.sock' } })?.perchEvent)
      .toBe('tool')
    // When a launch hands approvals back to the agent, the hook defers instead of gating.
    expect(antigravityAdapter.deferPermissionOutput?.({ event: 'tool', raw: {}, env: {} }))
      .toEqual({ decision: 'allow' })
  })
})

describe('antigravity fail-closed hook', () => {
  test('a paused Antigravity tool hook asks instead of leaving the tool ungated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-agy-paused-'))
    try {
      writeFileSync(join(dir, 'paused'), '')
      const proc = Bun.spawn([process.execPath, hookScriptPath, '--adapter', 'antigravity', 'tool'], {
        stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
        env: { ...process.env, PERCH_HOME: dir },
      })
      proc.stdin.write(JSON.stringify({ conversationId: 'c1', toolCall: { name: 'run_command', args: {} } }))
      proc.stdin.end()
      expect(await proc.exited).toBe(0)
      expect(JSON.parse((await new Response(proc.stdout).text()).trim())).toEqual({ decision: 'ask' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('end-to-end hook.ts against Watcher', () => {
  async function startTestWatcher() {
    const dir = mkdtempSync(join(tmpdir(), 'perch-e2e-adapter-'))
    const sock = join(dir, 'watcher.sock')
    const w = new Watcher(join(dir, 'perch.db'), { home: dir, env: {} })
    const server = Bun.serve({
      unix: sock,
      fetch: async (req) => {
        const path = new URL(req.url).pathname
        const b = req.method === 'POST' ? await req.json() : {}
        const json = (x: unknown) => Response.json(x)
        switch (path) {
          case '/status': return json({ ok: true })
          case '/version': return json({ protocol: 4 })
          case '/hook/start': return json(w.sessionStart(b) ?? {})
          case '/hook/stop': return json((await w.stop(b)) ?? {})
          case '/hook/prompt': return json(w.userPrompt(b) ?? {})
          case '/hook/tool': return json(w.activity(b) ?? {})
          case '/hook/result': return json(w.answeredAtLaptop(b) ?? {})
          case '/hook/end': return json({ ok: w.endFromHook(b) })
          case '/hook/permission':
            return b?.poll === true
              ? json(await w.startPermission({ ...b, signal: req.signal }))
              : json({ decision: await w.permission(b, req.signal) })
          default: return new Response('not found', { status: 404 })
        }
      },
    })
    const runHook = (args: string[], stdinObj: unknown, env: Record<string, string> = {}) => {
      const proc = Bun.spawn([process.execPath, hookScriptPath, ...args], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, PERCH_HOME: dir, PERCH_PERMISSION_TIMEOUT: '15', ...env },
      })
      proc.stdin.write(JSON.stringify(stdinObj))
      proc.stdin.end()
      return proc
    }
    return { dir, w, server, runHook, cleanup: () => { server.stop(true); w.db.close(); rmSync(dir, { recursive: true, force: true }) } }
  }

  test('Codex hook lifecycle emits agent=codex and handles away-mode permission allow/block', async () => {
    const env = await startTestWatcher()
    try {
      // Start session (Codex CLI)
      const pStart = env.runHook(
        ['--adapter', 'codex', 'start'],
        { session_id: 'cx-e2e', cwd: '/repo/codex' },
        { PERCH_KEYS: '/tmp/fake.sock', PERCH_AGENT: 'codex', PERCH_AGENT_DESKTOP: '0' },
      )
      expect(await pStart.exited).toBe(0)

      const outbox = env.w.db.query('select json from outbox order by seq').all() as { json: string }[]
      const startMsg = outbox.map((r) => JSON.parse(r.json)).find((m) => m.type === 'session_start')
      expect(startMsg.body.agent).toBe('codex')
      expect(startMsg.body.agent_desktop).toBe(false)

      // Away mode: the CLI keeps its own approval prompt, and a phone answer is typed into it.
      env.w.away = true
      const sent: string[] = []
      env.w.keys = async (_sock: string, data: string) => (sent.push(data), true)
      env.w.screen = async () => ({
        cols: 80, rows: 24, cursor: { row: 0, col: 0 }, version: 1, menu: true,
        lines: [
          { text: 'Yes, proceed', highlight: false, selected: true },
          { text: 'No, continue without running it', highlight: false, selected: false },
        ],
      }) as any
      const pPerm = env.runHook(
        ['--adapter', 'codex', 'permission'],
        { session_id: 'cx-e2e', cwd: '/repo/codex', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
        { PERCH_KEYS: '/tmp/fake.sock', PERCH_AGENT: 'codex', PERCH_AGENT_DESKTOP: '0' },
      )

      expect(await pPerm.exited).toBe(0)
      // No hook verdict: Codex draws the prompt itself.
      expect((await new Response(pPerm.stdout).text()).trim()).toBe('')

      let reqId = ''
      for (let i = 0; i < 40 && !reqId; i++) {
        await Bun.sleep(25)
        const row = env.w.db.query('select id from pending_perms where session_id = ?').get('cx-e2e') as { id: string } | null
        if (row) reqId = row.id
      }
      expect(reqId).not.toBe('')
      const attention = (env.w.db.query('select json from outbox order by seq').all() as { json: string }[])
        .map((r) => JSON.parse(r.json)).find((m) => m.type === 'needs_attention')
      expect(attention?.body.request_id).toBe(reqId)

      env.w.receive({
        id: 'dec-1',
        ts: new Date().toISOString(),
        type: 'decision',
        session_id: 'cx-e2e',
        body: { request_id: reqId, behavior: 'deny', message: 'Blocked on phone' },
      })
      for (let i = 0; i < 40 && !sent.length; i++) await Bun.sleep(25)
      expect(sent).toEqual(['d'])
      let result: any
      for (let i = 0; i < 40 && !result; i++) {
        await Bun.sleep(25)
        result = (env.w.db.query('select json from outbox order by seq').all() as { json: string }[])
          .map((r) => JSON.parse(r.json)).find((m) => m.type === 'decision_result')
      }
      expect(result?.body.ok).toBe(true)
    } finally {
      env.cleanup()
    }
  })

  test('Antigravity desktop keeps its own PreToolUse answer unless the chat chooses this phone', async () => {
    const env = await startTestWatcher()
    try {
      const pStart = env.runHook(
        ['--adapter', 'antigravity', 'start'],
        {
          conversationId: 'ag-desk-1',
          cwd: '/repo/ide',
          transcriptPath: '/Users/me/.gemini/antigravity-ide/transcript.jsonl',
        },
        {},
      )
      expect(await pStart.exited).toBe(0)

      // A desktop thread stays off the phone until it has real activity.
      const events = () => (env.w.db.query('select json from outbox order by seq').all() as { json: string }[])
        .map((r) => JSON.parse(r.json))
      expect(events().map((m) => m.type)).not.toContain('session_start')

      // Away mode, manual approvals still owned by the app: `allow` hands the tool back to the
      // IDE's own permission policy, and no phone card is created.
      env.w.away = true
      const tool = {
        conversationId: 'ag-desk-1',
        cwd: '/repo/ide',
        transcriptPath: '/Users/me/.gemini/antigravity-ide/transcript.jsonl',
        toolCall: { id: 'tc-1', name: 'run_command', args: { CommandLine: 'bun test' } },
      }
      const pTool = env.runHook(['--adapter', 'antigravity', 'tool'], tool, {})
      expect(await pTool.exited).toBe(0)
      expect(JSON.parse((await new Response(pTool.stdout).text()).trim())).toEqual({ decision: 'allow' })
      expect(env.w.db.query('select 1 from pending_perms where session_id = ?').get('ag-desk-1')).toBeNull()
      // The tool proves a real turn, so the session is announced now.
      const startMsg = events().find((m) => m.type === 'session_start')
      expect(startMsg.body.agent).toBe('antigravity')
      expect(startMsg.body.agent_desktop).toBe(true)
      expect(startMsg.body.manual_approvals_supported).toBe(true)

      // Opting the chat into phone-owned manual approvals gates the next tool to the phone.
      const phone = 'P'.repeat(43)
      env.w.set('phones', JSON.stringify([{ name: 'Phone', pubkey: phone }]))
      env.w.receive({
        id: 'set-owner', ts: new Date().toISOString(), type: 'set_auto_approve',
        session_id: 'ag-desk-1', body: { manual: 'phone' },
      }, phone)
      const pGate = env.runHook(['--adapter', 'antigravity', 'tool'], tool, {})
      let reqId = ''
      for (let i = 0; i < 40 && !reqId; i++) {
        await Bun.sleep(25)
        const row = env.w.db.query('select id from pending_perms where session_id = ?').get('ag-desk-1') as { id: string } | null
        if (row) reqId = row.id
      }
      expect(reqId).not.toBe('')
      env.w.receive({
        id: 'dec-2',
        ts: new Date().toISOString(),
        type: 'decision',
        session_id: 'ag-desk-1',
        body: { request_id: reqId, behavior: 'allow' },
      }, phone)

      expect(await pGate.exited).toBe(0)
      const stdout = await new Response(pGate.stdout).text()
      expect(JSON.parse(stdout.trim())).toEqual({ decision: 'auto_approve' })

      // Attempting to send a phone prompt to a desktop session fails cleanly without PTY
      env.w.receive({
        id: 'msg-desk-1',
        ts: new Date().toISOString(),
        type: 'prompt',
        session_id: 'ag-desk-1',
        body: { text: 'hello desktop' },
      })
      let failed: any
      for (let i = 0; i < 80 && !failed; i++) {
        await Bun.sleep(25)
        failed = events().find((m) => m.type === 'delivery_failed')
      }
      // No sidecar was installed in this throwaway home, so the prompt cannot be delivered.
      expect(failed?.body?.error).toContain('perch antigravity install')
    } finally {
      env.cleanup()
    }
  })
})

describe('phone-started launch args', () => {
  test('codex and agy receive the initial prompt only for a phone start', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-adapter-'))
    const base = {
      homeDir: home,
      perchHome: join(home, '.perch'),
      bunPath: '/opt/bun',
      hookScriptPath: '/opt/hook.ts',
      permissionTimeout: 600,
      env: {},
      keysSock: join(home, 'keys.sock'),
      args: ['--model', 'x'],
      cwd: '/work',
    }
    try {
      delete process.env.PERCH_START_REF
      // Codex runs without its app-server daemon so hooks inherit this launcher's env.
      expect(codexAdapter.buildLaunchSpec!({ ...base }).args).toEqual(['--no-daemon', '--model', 'x'])
      expect(codexAdapter.buildLaunchSpec!({ ...base, args: ['--no-daemon', '--model', 'x'] }).args)
        .toEqual(['--no-daemon', '--model', 'x'])
      expect(agyAdapter.buildLaunchSpec!({ ...base }).args).toEqual(['--model', 'x'])
      // The agent's skip-permissions flag becomes the generic approval policy; a normal launch
      // keeps Perch gating.
      expect(agyAdapter.buildLaunchSpec!({ ...base, args: ['--dangerously-skip-permissions'] }).env.PERCH_APPROVAL_POLICY).toBe('agent')
      expect(agyAdapter.buildLaunchSpec!({ ...base }).env.PERCH_APPROVAL_POLICY).toBeUndefined()

      process.env.PERCH_START_REF = 'ref-1'
      expect(codexAdapter.buildLaunchSpec!({ ...base, initialPrompt: 'hello' }).args)
        .toEqual(['--no-daemon', '--model', 'x', '--', 'hello'])
      expect(agyAdapter.buildLaunchSpec!({ ...base, initialPrompt: 'hello' }).args)
        .toEqual(['--add-dir', '/work', '--prompt-interactive=hello', '--model', 'x'])
      // A prompt starting with `-` must stay a prompt for both agents.
      expect(codexAdapter.buildLaunchSpec!({ ...base, initialPrompt: '--help' }).args)
        .toEqual(['--no-daemon', '--model', 'x', '--', '--help'])
      expect(agyAdapter.buildLaunchSpec!({ ...base, initialPrompt: '--help' }).args)
        .toEqual(['--add-dir', '/work', '--prompt-interactive=--help', '--model', 'x'])
    } finally {
      delete process.env.PERCH_START_REF
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('agy reports a resumed conversation id', () => {
    expect(agyAdapter.resumeSessionId?.([])).toBeNull()
    expect(agyAdapter.resumeSessionId?.(['--model', 'x'])).toBeNull()
    expect(agyAdapter.resumeSessionId?.(['--conversation=4e7797a5-087a-4b7c-9b8e-b38be6784b6b']))
      .toBe('4e7797a5-087a-4b7c-9b8e-b38be6784b6b')
    expect(agyAdapter.resumeSessionId?.(['--conversation', 'abc123'])).toBe('abc123')
    // Never treat a missing value or an arbitrary path/flag as a session id.
    expect(agyAdapter.resumeSessionId?.(['--conversation='])).toBeNull()
    expect(agyAdapter.resumeSessionId?.(['--conversation=../x'])).toBeNull()
    expect(agyAdapter.resumeSessionId?.(['--conversation', '--model'])).toBeNull()
    expect(agyAdapter.resumeSessionId?.(['--conversation=abc def'])).toBeNull()
  })
})

describe('desktop prompt delivery', () => {
  /// A stand-in for the Codex CLI: answers the queue-support probe and records real queue calls.
  function fakeCodex(dir: string): { bin: string; log: string } {
    const bin = join(dir, 'codex')
    const log = join(dir, 'queue.log')
    writeFileSync(bin, [
      `#!${process.execPath}`,
      `import { appendFileSync } from 'node:fs'`,
      `const a = process.argv.slice(2)`,
      `if (a[0] === 'queue' && a[1] === '--help') { console.log('Usage: codex queue --thread <THREAD> --message <TEXT>'); process.exit(0) }`,
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n')`,
    ].join('\n') + '\n')
    chmodSync(bin, 0o755)
    return { bin, log }
  }

  function withCodexBin<T>(bin: string, run: () => Promise<T>): Promise<T> {
    const previous = process.env.PERCH_CODEX_BIN
    process.env.PERCH_CODEX_BIN = bin
    resetCodexQueueCache()
    return run().finally(() => {
      if (previous === undefined) delete process.env.PERCH_CODEX_BIN
      else process.env.PERCH_CODEX_BIN = previous
      resetCodexQueueCache()
    })
  }

  test('Codex prompts are queued into the existing thread with untouched text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-codex-queue-'))
    const { bin, log } = fakeCodex(dir)
    try {
      await withCodexBin(bin, async () => {
        expect(resolveCodexQueueBin()).toBe(bin)
        const text = 'line one — ünïcode\nline two'
        expect(await codexAdapter.sendDesktopPrompt!({ sessionId: 'abc-123', text, homeDir: dir, perchHome: dir }))
          .toEqual({ ok: true })
        expect(JSON.parse(readFileSync(log, 'utf8').trim()))
          .toEqual(['queue', '--thread=abc-123', `--message=${text}`])
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Codex delivery failures surface the CLI error and reject unsafe ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-codex-queue-'))
    const bin = join(dir, 'codex')
    writeFileSync(bin, [
      `#!${process.execPath}`,
      `const a = process.argv.slice(2)`,
      `if (a[0] === 'queue' && a[1] === '--help') { console.log('--thread'); process.exit(0) }`,
      `console.error('Error: no rollout found for thread id nope')`,
      `process.exit(1)`,
    ].join('\n') + '\n')
    chmodSync(bin, 0o755)
    try {
      await withCodexBin(bin, async () => {
        const failed = await codexAdapter.sendDesktopPrompt!({
          sessionId: 'nope', text: 'hello', homeDir: dir, perchHome: dir,
        })
        expect(failed.ok).toBe(false)
        expect(failed.error).toContain('no rollout found')
        const unsafe = await codexAdapter.sendDesktopPrompt!({
          sessionId: '--help', text: 'hello', homeDir: dir, perchHome: dir,
        })
        expect(unsafe.ok).toBe(false)
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Antigravity installs and removes only its own sidecar', () => {
    const home = mkdtempSync(join(tmpdir(), 'perch-sidecar-'))
    try {
      const configPath = antigravityConfigPath(home)
      mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
      writeFileSync(configPath, JSON.stringify({
        userSettings: { theme: 'dark' },
        sidecars: { 'swarm/swarm_board': { projectId: 'p-1', enabled: true } },
      }))
      const res = installAntigravitySidecar({
        homeDir: home, perchHome: join(home, '.perch'), bunPath: '/opt/bun',
      })
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      expect(config.userSettings.theme).toBe('dark')
      expect(config.sidecars['swarm/swarm_board'].projectId).toBe('p-1')
      expect(config.sidecars.perch.enabled).toBe(true)
      const manifest = JSON.parse(readFileSync(join(res.path, 'sidecar.json'), 'utf8'))
      expect(manifest.command).toBe('/opt/bun')
      expect(manifest.args).toEqual(['bridge.ts'])
      expect(manifest.restart_policy).toBe('always')
      expect(existsSync(join(res.path, 'bridge.ts'))).toBe(true)
      expect(antigravitySidecarInstalled(home)).toBe(true)

      uninstallAntigravitySidecar({ homeDir: home })
      const after = JSON.parse(readFileSync(configPath, 'utf8'))
      expect(after.sidecars.perch).toBeUndefined()
      expect(after.sidecars['swarm/swarm_board'].enabled).toBe(true)
      expect(existsSync(res.path)).toBe(false)
      expect(antigravitySidecarInstalled(home)).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('Antigravity prompts travel over the sidecar socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-sidecar-'))
    const sock = join(dir, 'sidecar.sock')
    const previous = process.env.PERCH_ANTIGRAVITY_SOCKET
    process.env.PERCH_ANTIGRAVITY_SOCKET = sock
    const seen: any[] = []
    const server = Bun.serve({
      unix: sock,
      async fetch(req) {
        seen.push(await req.json())
        return Response.json({ ok: true })
      },
    })
    try {
      expect(await sendAntigravityPrompt({
        conversationId: 'conv-1', text: 'hello\nworld', homeDir: dir,
      })).toEqual({ ok: true })
      expect(seen).toEqual([{ conversation_id: 'conv-1', text: 'hello\nworld' }])
    } finally {
      server.stop(true)
      if (previous === undefined) delete process.env.PERCH_ANTIGRAVITY_SOCKET
      else process.env.PERCH_ANTIGRAVITY_SOCKET = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the sidecar bridge uses language_server agentapi and drops boot-log noise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-bridge-'))
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    const log = join(dir, 'agentapi.log')
    // Antigravity sets ANTIGRAVITY_AGENTAPI_EXE to its language_server binary; `agentapi` there
    // is a subcommand, not a separate executable.
    const exe = join(binDir, 'language_server')
    writeFileSync(exe, [
      `#!${process.execPath}`,
      `import { appendFileSync } from 'node:fs'`,
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
      `console.error('ERROR: logging before google.Init: I1216 22:44:39.781858 1 server.go:3499] Starting language server process')`,
      `console.error('conversation not found')`,
      `process.exit(1)`,
    ].join('\n') + '\n')
    chmodSync(exe, 0o755)
    const sock = join(dir, 'bridge.sock')
    const bridgePath = new URL('../src/antigravity-bridge.ts', import.meta.url).pathname
    const bridge = Bun.spawn([process.execPath, bridgePath], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, PERCH_ANTIGRAVITY_SOCKET: sock, ANTIGRAVITY_AGENTAPI_EXE: exe },
    })
    try {
      let up = false
      for (let i = 0; i < 100 && !up; i++) {
        await Bun.sleep(25)
        try { up = (await fetch('http://perch/health', { unix: sock })).ok } catch {}
      }
      expect(up).toBe(true)
      const res = await fetch('http://perch/send', {
        unix: sock,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversation_id: 'conv-9', text: 'hello' }),
      })
      expect(await res.json()).toEqual({ ok: false, error: 'conversation not found' })
      expect(JSON.parse(readFileSync(log, 'utf8').trim()))
        .toEqual(['agentapi', 'send-message', '--as-user', 'conv-9', 'hello'])
    } finally {
      bridge.kill()
      await bridge.exited
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the sidecar bridge runs agentapi --as-user with the exact prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'perch-bridge-'))
    const binDir = join(dir, 'bin')
    mkdirSync(binDir)
    const log = join(dir, 'agentapi.log')
    const agentapi = join(binDir, 'agentapi')
    writeFileSync(agentapi, [
      `#!${process.execPath}`,
      `import { appendFileSync } from 'node:fs'`,
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n')`,
    ].join('\n') + '\n')
    chmodSync(agentapi, 0o755)
    const sock = join(dir, 'bridge.sock')
    const bridgePath = new URL('../src/antigravity-bridge.ts', import.meta.url).pathname
    const bridge = Bun.spawn([process.execPath, bridgePath], {
      stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
      env: {
        ...process.env,
        PERCH_ANTIGRAVITY_SOCKET: sock,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      },
    })
    try {
      let up = false
      for (let i = 0; i < 100 && !up; i++) {
        await Bun.sleep(25)
        try { up = (await fetch('http://perch/health', { unix: sock })).ok } catch {}
      }
      expect(up).toBe(true)
      const res = await fetch('http://perch/send', {
        unix: sock,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ conversation_id: 'conv-9', text: 'hello\nworld' }),
      })
      expect(await res.json()).toEqual({ ok: true })
      expect(JSON.parse(readFileSync(log, 'utf8').trim()))
        .toEqual(['send-message', '--as-user', 'conv-9', 'hello\nworld'])
    } finally {
      bridge.kill()
      await bridge.exited
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
