import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { codexComposer } from '../cli-composer'
import { shellQuote } from './types'
import type {
  AgentAdapter,
  HookConfigOptions,
  HookInvocationContext,
  InstallHooksOptions,
  LaunchSpec,
  LaunchSpecOptions,
  NormalizedHookResult,
  PermissionDecision,
} from './types'

const MARKER = '--adapter codex'

const hookCmd = (opts: HookConfigOptions, event: string) =>
  `${shellQuote(opts.bunPath)} ${shellQuote(opts.hookScriptPath)} ${MARKER} ${event}`

export function codexHooksPath(homeDir: string, env: Record<string, string | undefined> = process.env): string {
  const codexHome = env.CODEX_HOME?.trim() || join(homeDir, '.codex')
  return join(codexHome, 'hooks.json')
}

/// Older Codex builds only dispatch hooks when this feature flag is on. Warn instead of editing
/// the user's config.toml.
export function codexHooksHint(homeDir: string, env: Record<string, string | undefined> = process.env): string | null {
  const codexHome = env.CODEX_HOME?.trim() || join(homeDir, '.codex')
  const path = join(codexHome, 'config.toml')
  if (!existsSync(path)) return null
  try {
    const text = readFileSync(path, 'utf8')
    if (/\bcodex_hooks\s*=\s*true\b/.test(text)) return null
  } catch { return null }
  return `Codex hooks may be disabled: add codex_hooks = true under [features] in ${path} if sessions do not appear.`
}

function isPerchEntry(entry: any): boolean {
  if (!entry || typeof entry !== 'object') return false
  if (typeof entry.command === 'string' && entry.command.includes(MARKER)) return true
  if (Array.isArray(entry.hooks)) {
    return entry.hooks.some((h: any) => typeof h?.command === 'string' && h.command.includes(MARKER))
  }
  return false
}

/// True when this machine already has user-level Perch hooks for Codex. Used after an update to
/// refresh the hook events only for agents the user actually set up.
export function codexHooksInstalled(homeDir: string, env: Record<string, string | undefined> = process.env): boolean {
  const path = codexHooksPath(homeDir, env)
  if (!existsSync(path)) return false
  try {
    const existing = readJsonFile(path)
    return Object.values(existing.hooks ?? {}).some((entries: any) =>
      Array.isArray(entries) && entries.some((entry: any) => isPerchEntry(entry)))
  } catch {
    return false
  }
}

function readJsonFile(path: string): Record<string, any> {
  if (!existsSync(path)) return {}
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`refusing to overwrite non-object hooks file: ${path}`)
  }
  return parsed
}

// `codex queue` was added after the oldest bundled CLIs; probe once instead of assuming that any
// `codex` on PATH can queue. The result is cached so capability checks stay cheap.
const queueBinCache = new Map<string, { bin: string | null; at: number }>()

function supportsQueue(bin: string): boolean {
  if (!existsSync(bin)) return false
  try {
    const p = spawnSync(bin, ['queue', '--help'], { encoding: 'utf8', timeout: 5_000 })
    return p.status === 0 && /--thread/.test(`${p.stdout}${p.stderr}`)
  } catch {
    return false
  }
}

/// Finds a Codex CLI that can queue a message into an existing thread. Desktop builds bundle their
/// own CLI under the app, which is often the only copy on a machine, so PATH alone is not enough.
export function resolveCodexQueueBin(env: Record<string, string | undefined> = process.env): string | null {
  const key = `${env.PERCH_CODEX_BIN ?? ''}\0${env.PATH ?? ''}`
  const cached = queueBinCache.get(key)
  if (cached && Date.now() - cached.at < 60_000) return cached.bin
  const explicit = env.PERCH_CODEX_BIN?.trim()
  const candidates = explicit
    ? [explicit]
    : [
        ...(env.PATH ?? '').split(':').filter(Boolean),
        join(homedir(), '.local', 'bin'),
        join(homedir(), '.bun', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        join(homedir(), 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        '/Applications/Codex.app/Contents/Resources/codex-cli/bin',
        // Newer desktop builds ship as ChatGPT.app with the same bundled CLI layout.
        join(homedir(), 'Applications', 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin'),
        '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin',
      ].map((dir) => join(dir, 'codex'))
  const bin = [...new Set(candidates)].find(supportsQueue) ?? null
  queueBinCache.set(key, { bin, at: Date.now() })
  return bin
}

/// Tests install fake binaries under different names; forget what was probed before.
export function resetCodexQueueCache(): void {
  queueBinCache.clear()
}

const clipError = (text: string) => text.replace(/\s+/g, ' ').replace(/^error:\s*/i, '').trim().slice(0, 300)

async function queueCodexPrompt(sessionId: string, text: string): Promise<{ ok: boolean; error?: string }> {
  // Conversation ids are UUIDs; never let one be parsed as a flag.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(sessionId)) {
    return { ok: false, error: 'This conversation has an invalid id.' }
  }
  const bin = resolveCodexQueueBin()
  if (!bin) {
    return {
      ok: false,
      error: 'Codex CLI with queue support was not found. Install or update Codex, or set PERCH_CODEX_BIN.',
    }
  }
  // Equals forms keep a message that starts with `-` from being parsed as another flag. The
  // argument array means no shell is involved, so multiline and Unicode text arrive untouched.
  const spawnQueue = () => Bun.spawn([bin, 'queue', `--thread=${sessionId}`, `--message=${text}`], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: process.env,
  })
  let proc: ReturnType<typeof spawnQueue>
  try {
    proc = spawnQueue()
  } catch (e) {
    return { ok: false, error: `Could not run Codex: ${e instanceof Error ? e.message : String(e)}` }
  }
  const timer = setTimeout(() => { try { proc.kill() } catch {} }, 30_000)
  const code = await proc.exited
  clearTimeout(timer)
  if (code === 0) return { ok: true }
  const [stderr, stdout] = await Promise.all([
    new Response(proc.stderr).text(),
    new Response(proc.stdout).text(),
  ])
  const detail = clipError(stderr || stdout)
  return { ok: false, error: detail || `Codex could not queue the message (exit ${code}).` }
}

export const codexAdapter: AgentAdapter = {
  id: 'codex',
  command: 'codex',
  displayName: 'Codex',
  isDesktop: false,
  supportsPty: true,
  inlineShellPrefixes: ['!'],
  inlineShellAcceptance: 'typed',
  composer: codexComposer,
  // Codex confirms a submitted prompt through its UserPromptSubmit hook. Trust the hook rather
  // than the rollout transcript: newer Codex builds compress rollouts (`.jsonl.zst`), which the
  // plain-text reader cannot parse, so a message the agent took would otherwise be reported lost.
  promptAcceptance: 'hook',
  // Codex's approval overlay defaults (tui.keymap.approval): `y` approves the primary option,
  // `d` denies without guidance. The overlay is drawn only after PermissionRequest hooks return
  // no decision, so Perch lets the terminal own the prompt and relays a phone answer as a key.
  approvalKeys: { approve: 'y', deny: 'd' },
  approvalVisible: (snap) => snap.lines.some((line) =>
    /Yes, (proceed|just this once)|No, continue without running it/i.test(line)),

  normalizeHook(ctx: HookInvocationContext): NormalizedHookResult | null {
    const { event, raw, env } = ctx
    const session_id = typeof raw.session_id === 'string'
      ? raw.session_id
      : typeof raw.thread_id === 'string'
        ? raw.thread_id
        : ''
    if (!session_id) return null
    const keys = env.PERCH_KEYS ?? null
    // When the ChatGPT app fires user-level hooks (~/.codex/hooks.json), PERCH_KEYS is absent.
    const agent_desktop = env.PERCH_AGENT_DESKTOP === '1' || (env.PERCH_AGENT_DESKTOP !== '0' && !keys)
    // Codex's temporary prediction fork has no persisted transcript. It is internal model work,
    // never a user conversation; keep every lifecycle/tool/prompt/stop event out of Perch. Its
    // prompt is also caught by the app-generated prompt filter if it reaches us.
    if (agent_desktop && raw.transcript_path == null && raw.source === 'fork') return null
    const turn_id = typeof raw.turn_id === 'string'
      ? raw.turn_id
      : typeof raw.turnId === 'string'
        ? raw.turnId
        : undefined
    const base = {
      session_id,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      keys,
      transcript: typeof raw.transcript_path === 'string' ? raw.transcript_path : null,
      agent: 'codex',
      agent_desktop,
      ...(turn_id ? { turn_id } : {}),
    }
    switch (event) {
      case 'start':
        return { perchEvent: 'start', payload: { ...base, source: raw.source } }
      case 'stop':
        return {
          perchEvent: 'stop',
          payload: { ...base, text: raw.last_assistant_message ?? raw.message ?? '' },
          defaultOutput: {},
        }
      case 'prompt':
        return {
          perchEvent: 'prompt',
          payload: { ...base, text: raw.prompt ?? raw.user_prompt ?? '' },
        }
      case 'tool':
        return {
          perchEvent: 'tool',
          payload: {
            ...base,
            tool_name: raw.tool_name ?? 'tool',
            tool_input: raw.tool_input ?? {},
          },
        }
      case 'result':
        return { perchEvent: 'result', payload: { ...base, tool_name: raw.tool_name } }
      case 'end':
        return { perchEvent: 'end', payload: { ...base, reason: raw.reason ?? 'other' } }
      case 'permission':
        return {
          perchEvent: 'permission',
          payload: {
            ...base,
            tool_name: raw.tool_name ?? 'tool',
            tool_input: raw.tool_input ?? {},
          },
        }
      default:
        return null
    }
  },

  // The ChatGPT app shares its persistent message queue with the CLI. `codex queue` writes a user
  // turn into the existing thread; the desktop app polls the queue and fires the normal
  // UserPromptSubmit/Stop hooks when it consumes it.
  desktopPromptAvailable: () => resolveCodexQueueBin() != null,
  desktopPromptUnavailableReason: () =>
    'Install a Codex CLI that supports `codex queue` (the ChatGPT app bundles one) to accept prompts from Perch.',
  sendDesktopPrompt: ({ sessionId, text }) => queueCodexPrompt(sessionId, text),

  formatPermissionOutput(decision: PermissionDecision | null): Record<string, unknown> | null {
    if (!decision?.behavior) return null
    // Codex's PermissionRequest schema accepts only `behavior` and, for deny, `message`.
    // Reserved fields such as updatedInput/updatedPermissions fail the hook closed.
    const out = decision.behavior === 'deny'
      ? { behavior: 'deny', message: decision.message ?? 'Denied from phone' }
      : { behavior: 'allow' }
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: out } }
  },

  buildHookConfig(opts: HookConfigOptions): Record<string, unknown> {
    return {
      hooks: {
        SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: hookCmd(opts, 'start'), timeout: 10 }] }],
        // Codex caps SessionEnd at 3 seconds.
        SessionEnd: [{ matcher: '', hooks: [{ type: 'command', command: hookCmd(opts, 'end'), timeout: 3 }] }],
        UserPromptSubmit: [{ matcher: '', hooks: [{ type: 'command', command: hookCmd(opts, 'prompt'), timeout: 10 }] }],
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCmd(opts, 'tool'), timeout: 10 }] }],
        // Closes a pending phone card when the terminal answers the approval prompt itself.
        PostToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCmd(opts, 'result'), timeout: 10 }] }],
        PermissionRequest: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCmd(opts, 'permission'), timeout: opts.permissionTimeout }] }],
        Stop: [{ matcher: '', hooks: [{ type: 'command', command: hookCmd(opts, 'stop'), timeout: 10 }] }],
      },
    }
  },

  installHooks(opts: InstallHooksOptions): { configPath: string; changed: boolean } {
    const configPath = codexHooksPath(opts.homeDir, opts.env)
    mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
    const existing = readJsonFile(configPath)
    const existingHooks = existing.hooks && typeof existing.hooks === 'object' ? { ...existing.hooks } : {}
    const desired = (this.buildHookConfig(opts) as { hooks: Record<string, any[]> }).hooks
    for (const [event, entries] of Object.entries(desired)) {
      const current = Array.isArray(existingHooks[event]) ? existingHooks[event].filter((e: any) => !isPerchEntry(e)) : []
      existingHooks[event] = [...current, ...entries]
    }
    const next = { ...existing, hooks: existingHooks }
    const serialized = JSON.stringify(next, null, 2) + '\n'
    const before = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
    if (before !== serialized) writeFileSync(configPath, serialized)
    return { configPath, changed: before !== serialized }
  },

  uninstallHooks(opts: { homeDir: string; perchHome: string; env?: Record<string, string | undefined> }): { configPath: string; removed: boolean } {
    const configPath = codexHooksPath(opts.homeDir, opts.env)
    if (!existsSync(configPath)) return { configPath, removed: false }
    const existing = readJsonFile(configPath)
    if (!existing.hooks || typeof existing.hooks !== 'object') return { configPath, removed: false }
    let removed = false
    const nextHooks: Record<string, unknown> = {}
    for (const [event, entries] of Object.entries(existing.hooks)) {
      if (!Array.isArray(entries)) {
        nextHooks[event] = entries // unknown/legacy shape: preserve it untouched
        continue
      }
      const filtered = entries.filter((e: any) => {
        const match = isPerchEntry(e)
        if (match) removed = true
        return !match
      })
      if (filtered.length > 0) nextHooks[event] = filtered
    }
    if (removed) {
      writeFileSync(configPath, JSON.stringify({ ...existing, hooks: nextHooks }, null, 2) + '\n')
    }
    return { configPath, removed }
  },

  buildLaunchSpec(opts: LaunchSpecOptions): LaunchSpec {
    this.installHooks!(opts)
    // Codex 0.178 hands the TUI to a persistent app-server daemon, whose hooks run in the
    // daemon's environment, so this launcher's PERCH_KEYS would never reach them (the session
    // would look like a desktop app). Run the server in-process for Perch launches.
    const args = opts.args.includes('--no-daemon') ? opts.args : ['--no-daemon', ...opts.args]
    return {
      bin: 'codex',
      // Codex starts a thread, and fires SessionStart, only once it has a prompt. `--` keeps a
      // prompt starting with `-` from being parsed as another flag.
      args: opts.initialPrompt && process.env.PERCH_START_REF
        ? [...args, '--', opts.initialPrompt]
        : args,
      env: {
        ...process.env,
        PERCH_KEYS: opts.keysSock,
        PERCH_AGENT: 'codex',
        PERCH_AGENT_DESKTOP: '0',
      },
    }
  },
}
