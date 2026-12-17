import { mkdirSync, writeFileSync } from 'node:fs'
import { claudeComposer } from '../cli-composer'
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

const hookCmd = (opts: HookConfigOptions, event: string) =>
  `${shellQuote(opts.bunPath)} ${shellQuote(opts.hookScriptPath)} --adapter claude ${event}`

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  command: 'claude',
  displayName: 'Claude Code',
  isDesktop: false,
  supportsPty: true,
  inlineShellPrefixes: ['!'],
  inlineShellAcceptance: 'transcript',
  composer: claudeComposer,

  normalizeHook(ctx: HookInvocationContext): NormalizedHookResult | null {
    const { event, raw, env } = ctx
    const session_id = typeof raw.session_id === 'string' ? raw.session_id : ''
    if (!session_id) return null
    const base = {
      session_id,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
      keys: env.PERCH_KEYS ?? null,
      transcript: typeof raw.transcript_path === 'string' ? raw.transcript_path : null,
      agent: env.PERCH_AGENT ?? 'claude',
      agent_desktop: env.PERCH_AGENT_DESKTOP === '1',
    }
    switch (event) {
      case 'start':
        return { perchEvent: 'start', payload: { ...base, source: raw.source } }
      case 'stop':
        return { perchEvent: 'stop', payload: { ...base, text: raw.last_assistant_message ?? '' } }
      case 'prompt':
        return { perchEvent: 'prompt', payload: { ...base, text: raw.prompt ?? '' } }
      case 'tool':
        return {
          perchEvent: 'tool',
          payload: { ...base, tool_name: raw.tool_name, tool_input: raw.tool_input },
        }
      case 'result':
        return { perchEvent: 'result', payload: { ...base, tool_name: raw.tool_name } }
      case 'end':
        return { perchEvent: 'end', payload: { ...base, reason: raw.reason ?? 'other' } }
      case 'permission':
        return {
          perchEvent: 'permission',
          payload: { ...base, tool_name: raw.tool_name, tool_input: raw.tool_input },
        }
      default:
        return null
    }
  },

  formatPermissionOutput(decision: PermissionDecision | null): Record<string, unknown> | null {
    if (!decision) return null
    return {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision,
      },
    }
  },

  buildHookConfig(opts: HookConfigOptions): Record<string, unknown> {
    return {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: hookCmd(opts, 'start') }] }],
        SessionEnd: [{ hooks: [{ type: 'command', command: hookCmd(opts, 'end') }] }],
        Stop: [{ hooks: [{ type: 'command', command: hookCmd(opts, 'stop') }] }],
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCmd(opts, 'prompt') }] }],
        PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: hookCmd(opts, 'tool'), timeout: 10 }] }],
        PostToolUse: [{ matcher: 'AskUserQuestion|ExitPlanMode', hooks: [{ type: 'command', command: hookCmd(opts, 'result'), timeout: 10 }] }],
        PermissionRequest: [{ hooks: [{ type: 'command', command: hookCmd(opts, 'permission'), timeout: opts.permissionTimeout }] }],
      },
    }
  },

  installHooks(opts: InstallHooksOptions): { configPath: string; changed: boolean } {
    mkdirSync(opts.perchHome, { recursive: true, mode: 0o700 })
    const configPath = `${opts.perchHome}/hooks.json`
    writeFileSync(configPath, JSON.stringify(this.buildHookConfig(opts), null, 2))
    return { configPath, changed: true }
  },

  buildLaunchSpec(opts: LaunchSpecOptions): LaunchSpec {
    const { configPath } = this.installHooks!(opts)
    return {
      bin: 'claude',
      args: ['--settings', configPath, ...opts.args],
      env: { ...process.env, PERCH_KEYS: opts.keysSock, PERCH_AGENT: 'claude', PERCH_AGENT_DESKTOP: '0' },
    }
  },
}
