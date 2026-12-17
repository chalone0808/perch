import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  antigravitySidecarDisabled,
  antigravitySidecarHealth,
  antigravitySidecarInstalled,
  antigravitySidecarState,
  installAntigravitySidecar,
  sendAntigravityPrompt,
  uninstallAntigravitySidecar,
} from '../antigravity-sidecar'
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

const HOOK_KEY = 'perch'
const MARKER = '--adapter antigravity'

// Read-only tools are logged via /hook/tool without prompting the phone. Everything else,
// including unknown tools, MCP calls, subagents, and scheduling, is gated through Perch's
// approval flow. The retired names remain here for older Antigravity/agy builds.
const READ_ONLY_TOOLS = new Set([
  'read_file',
  'list_resources',
  'read_resource',
  'search_web',
  'view_file',
  'list_dir',
  'list_directory',
  'grep_search',
  'search_files',
  'read_url_content',
  'command_status',
  'browser_preview',
])

const hookCmd = (opts: HookConfigOptions, event: string) =>
  `${shellQuote(opts.bunPath)} ${shellQuote(opts.hookScriptPath)} ${MARKER} ${event}`

export function antigravityHooksPath(homeDir: string): string {
  return join(homeDir, '.gemini', 'config', 'hooks.json')
}

function readJsonFile(path: string): Record<string, any> {
  if (!existsSync(path)) return {}
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`refusing to overwrite non-object hooks file: ${path}`)
  }
  return parsed
}

function detectAntigravityFlavor(
  raw: Record<string, any>,
  env: Record<string, string | undefined>,
): { agent: 'agy' | 'antigravity'; agent_desktop: boolean } {
  if (env.PERCH_AGENT === 'agy') return { agent: 'agy', agent_desktop: false }
  if (env.PERCH_AGENT === 'antigravity') return { agent: 'antigravity', agent_desktop: true }
  const transcript = typeof raw.transcriptPath === 'string' ? raw.transcriptPath : ''
  if (transcript.includes('antigravity-cli')) return { agent: 'agy', agent_desktop: false }
  if (transcript.includes('antigravity-ide') || transcript.includes('/antigravity/')) {
    return { agent: 'antigravity', agent_desktop: true }
  }
  return env.PERCH_KEYS
    ? { agent: 'agy', agent_desktop: false }
    : { agent: 'antigravity', agent_desktop: true }
}

function buildAntigravityHookEntry(opts: HookConfigOptions): Record<string, unknown> {
  return {
    enabled: true,
    SessionStart: [{ type: 'command', command: hookCmd(opts, 'start'), timeout: 10 }],
    PreInvocation: [{ type: 'command', command: hookCmd(opts, 'prompt'), timeout: 10 }],
    PreToolUse: [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: hookCmd(opts, 'tool'), timeout: opts.permissionTimeout }],
      },
    ],
    // Closes a pending phone card when the terminal answers the approval prompt itself.
    PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCmd(opts, 'result'), timeout: 10 }] }],
    Stop: [{ type: 'command', command: hookCmd(opts, 'stop'), timeout: 10 }],
  }
}

function installAntigravityHooks(opts: InstallHooksOptions): { configPath: string; changed: boolean } {
  const configPath = antigravityHooksPath(opts.homeDir)
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 })
  const existing = readJsonFile(configPath)
  const next = { ...existing, [HOOK_KEY]: buildAntigravityHookEntry(opts) }
  const serialized = JSON.stringify(next, null, 2) + '\n'
  const before = existsSync(configPath) ? readFileSync(configPath, 'utf8') : ''
  if (before !== serialized) writeFileSync(configPath, serialized)
  return { configPath, changed: before !== serialized }
}

/// True when this machine already has enabled user-level Perch hooks for Antigravity/agy. A
/// deliberately disabled entry is left alone by the update refresh.
export function antigravityHooksInstalled(homeDir: string): boolean {
  const configPath = antigravityHooksPath(homeDir)
  if (!existsSync(configPath)) return false
  try {
    return readJsonFile(configPath)[HOOK_KEY]?.enabled === true
  } catch {
    return false
  }
}

function uninstallAntigravityHooks(opts: { homeDir: string; perchHome: string }): { configPath: string; removed: boolean } {
  const configPath = antigravityHooksPath(opts.homeDir)
  if (!existsSync(configPath)) return { configPath, removed: false }
  const existing = readJsonFile(configPath)
  if (!(HOOK_KEY in existing)) return { configPath, removed: false }
  delete existing[HOOK_KEY]
  writeFileSync(configPath, JSON.stringify(existing, null, 2) + '\n')
  return { configPath, removed: true }
}

function normalizeAntigravityHook(ctx: HookInvocationContext): NormalizedHookResult | null {
  const { event, raw, env } = ctx
  const session_id = typeof raw.conversationId === 'string'
    ? raw.conversationId
    : typeof raw.session_id === 'string'
      ? raw.session_id
      : ''
  if (!session_id) return null

  const { agent, agent_desktop } = detectAntigravityFlavor(raw, env)
  const cwd = typeof raw.cwd === 'string'
    ? raw.cwd
    : Array.isArray(raw.workspacePaths) && typeof raw.workspacePaths[0] === 'string'
      ? raw.workspacePaths[0]
      : ''
  const transcript = typeof raw.transcriptPath === 'string'
    ? raw.transcriptPath
    : typeof raw.transcript_path === 'string'
      ? raw.transcript_path
      : null
  const base = {
    session_id,
    cwd,
    keys: agent_desktop ? null : (env.PERCH_KEYS ?? null),
    transcript,
    agent,
    agent_desktop,
  }

  // Global agy hooks outlive a `perch agy` run. A CLI agy that Perch did not launch carries no
  // keys socket; leave it entirely to agy's own permission mode instead of gating its tools.
  // An explicit noop matters: returning null would make hook.ts emit its fail-closed `ask`.
  if (agent === 'agy' && !env.PERCH_KEYS) {
    return { perchEvent: 'noop', payload: base }
  }

  switch (event) {
    case 'start':
      return { perchEvent: 'start', payload: base, defaultOutput: {} }
    case 'prompt': {
      // PreInvocation runs before every model call in a turn; only record the user's prompt once.
      // Protojson may encode the number as a string, so coerce before comparing.
      const invocationNum = Number(raw.invocationNum)
      if (Number.isFinite(invocationNum) && invocationNum > 1) {
        return { perchEvent: 'noop', payload: base, defaultOutput: {} }
      }
      const text = typeof raw.lastUserInput === 'string' ? raw.lastUserInput : ''
      if (!text) return { perchEvent: 'noop', payload: base, defaultOutput: {} }
      return { perchEvent: 'prompt', payload: { ...base, text }, defaultOutput: {} }
    }
    case 'tool': {
      const tool_name = typeof raw.toolCall?.name === 'string'
        ? raw.toolCall.name
        : typeof raw.tool_name === 'string'
          ? raw.tool_name
          : 'tool'
      const tool_input = raw.toolCall?.args ?? raw.tool_input ?? {}
      const gate = env.PERCH_AGY_GATE_ALL === '1' || !READ_ONLY_TOOLS.has(tool_name)
      return {
        perchEvent: 'tool',
        payload: { ...base, tool_name, tool_input },
        alsoCheckPermission: gate,
        // Read-only tools only: `allow` defers to Antigravity's own policy; it does not approve.
        defaultOutput: { decision: 'allow' },
      }
    }
    case 'result': {
      const tool_name = typeof raw.toolCall?.name === 'string'
        ? raw.toolCall.name
        : typeof raw.tool_name === 'string'
          ? raw.tool_name
          : undefined
      return { perchEvent: 'result', payload: { ...base, tool_name }, defaultOutput: {} }
    }
    case 'stop':
      // No decision means allow the stop; `continue` would re-enter the execution loop.
      return { perchEvent: 'stop', payload: { ...base, text: '' }, defaultOutput: {} }
    default:
      return null
  }
}

function formatAntigravityPermissionOutput(decision: PermissionDecision | null): Record<string, unknown> | null {
  if (!decision) return { decision: 'ask' }
  if (decision.behavior === 'deny') {
    return {
      decision: 'deny',
      reason: decision.message ?? 'Denied from phone',
    }
  }
  const out: Record<string, unknown> = { decision: 'auto_approve' }
  if (decision.updatedInput && typeof decision.updatedInput === 'object') {
    out.overwrite = decision.updatedInput
  }
  return out
}

/** Antigravity IDE / Antigravity 2.0 (desktop, global ~/.gemini/config/hooks.json, no PTY). */
export const antigravityAdapter: AgentAdapter = {
  id: 'antigravity',
  command: 'antigravity',
  displayName: 'Antigravity IDE',
  isDesktop: true,
  supportsPty: false,
  inlineShellPrefixes: [],
  inlineShellAcceptance: 'transcript',
  promptAcceptance: 'hook',
  normalizeHook: normalizeAntigravityHook,
  formatPermissionOutput: formatAntigravityPermissionOutput,
  // `allow` defers to Antigravity's own policy; it does not approve the tool.
  deferPermissionOutput: () => ({ decision: 'allow' }),
  buildHookConfig: (opts) => ({ [HOOK_KEY]: buildAntigravityHookEntry(opts) }),
  installHooks: installAntigravityHooks,
  uninstallHooks: uninstallAntigravityHooks,
  // `agentapi send-message --as-user` is only allowed inside an Antigravity sidecar, so prompts
  // go through the bridge that `perch antigravity install` registers with the app.
  installSidecar: (opts) => installAntigravitySidecar(opts),
  uninstallSidecar: (opts) => uninstallAntigravitySidecar(opts),
  desktopPromptAvailable: ({ homeDir }) => antigravitySidecarInstalled(homeDir),
  desktopPromptHealth: ({ homeDir }) => antigravitySidecarHealth(homeDir),
  desktopPromptUnavailableReason: ({ homeDir }) => {
    switch (antigravitySidecarState(homeDir)) {
      case 'disabled':
        return antigravitySidecarDisabled(homeDir)
          ? 'Antigravity prompt delivery is turned off in ~/.gemini/config/config.json.'
          : 'Run `perch antigravity install` and restart Antigravity to accept prompts from Perch.'
      case 'missing':
        return 'Run `perch antigravity install` and restart Antigravity to accept prompts from Perch.'
      default:
        return 'Antigravity is not running the Perch sidecar; restart Antigravity.'
    }
  },
  sendDesktopPrompt: ({ sessionId, text, homeDir }) =>
    sendAntigravityPrompt({ conversationId: sessionId, text, homeDir }),
}

/** Antigravity CLI (`agy`, PTY-backed, shares ~/.gemini/config/hooks.json). */
export const agyAdapter: AgentAdapter = {
  id: 'agy',
  command: 'agy',
  displayName: 'Antigravity CLI (agy)',
  isDesktop: false,
  supportsPty: true,
  inlineShellPrefixes: ['!'],
  inlineShellAcceptance: 'typed',
  promptAcceptance: 'hook',
  // agy's approval prompt is a numbered list that submits on the number key, e.g.
  //   1. Yes, allow creation
  //   2. Yes, and always allow non-workspace access
  //   3. No, deny creation
  // Parse the visible option instead of assuming its position: hook-triggered prompts can offer
  // fewer choices than ordinary ones. The first plain Yes/Allow option is the one-time approval.
  approvalKeyFromScreen: (snap, action) => {
    const options = snap.lines.map((line) => {
      const m = /^\s*>?\s*(\d+)[.)]\s+(.*)$/.exec(line)
      return m ? { key: m[1]!, label: m[2]! } : null
    }).filter((o): o is { key: string; label: string } => o !== null)
    const pick = action === 'deny'
      ? (o: { label: string }) => /^(no|deny)\b/i.test(o.label)
      : (o: { label: string }) => /^(yes|allow|approve)\b/i.test(o.label) && !/always/i.test(o.label)
    return options.find(pick)?.key ?? null
  },
  approvalVisible: (snap) => {
    const numbered = snap.lines.filter((line) => /^\s*>?\s*\d+[.)]\s+/.test(line))
    return numbered.some((l) => /^\s*>?\s*\d+[.)]\s+(yes|allow|approve)\b/i.test(l)) &&
      numbered.some((l) => /^\s*>?\s*\d+[.)]\s+(no|deny)\b/i.test(l))
  },
  normalizeHook: normalizeAntigravityHook,
  formatPermissionOutput: formatAntigravityPermissionOutput,
  // `allow` defers to Antigravity's own policy; it does not approve the tool.
  deferPermissionOutput: () => ({ decision: 'allow' }),
  resumeSessionId(args: string[]): string | null {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]
      const value = arg.startsWith('--conversation=')
        ? arg.slice('--conversation='.length)
        : arg === '--conversation' ? args[i + 1] : undefined
      if (value && !value.startsWith('-') && /^[A-Za-z0-9._-]{1,128}$/.test(value)) return value
    }
    return null
  },
  buildHookConfig: (opts) => ({ [HOOK_KEY]: buildAntigravityHookEntry(opts) }),
  installHooks: installAntigravityHooks,
  uninstallHooks: uninstallAntigravityHooks,
  buildLaunchSpec(opts: LaunchSpecOptions): LaunchSpec {
    installAntigravityHooks(opts)
    const phoneStart = Boolean(process.env.PERCH_START_REF)
    // Carried into the hook environment so the tool gate stays out of the way when the user
    // explicitly asked agy to skip its own permission prompts.
    const skipPermissions = opts.args.some(
      (arg) => arg === '--dangerously-skip-permissions' || arg === '--dangerously-skip-permissions=true',
    )
    return {
      bin: 'agy',
      args: [
        // A phone-created folder is attached explicitly so its workspace customizations load.
        ...(opts.cwd && phoneStart ? ['--add-dir', opts.cwd] : []),
        // agy only starts a conversation, and therefore fires SessionStart, with an initial prompt.
        // The equals form keeps a prompt starting with `-` from being parsed as another flag.
        ...(opts.initialPrompt && phoneStart ? [`--prompt-interactive=${opts.initialPrompt}`] : []),
        ...opts.args,
      ],
      env: {
        ...process.env,
        PERCH_KEYS: opts.keysSock,
        PERCH_AGENT: 'agy',
        PERCH_AGENT_DESKTOP: '0',
        ...(skipPermissions ? { PERCH_APPROVAL_POLICY: 'agent' } : {}),
      },
    }
  },
}
