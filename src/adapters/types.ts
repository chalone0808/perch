// Shared interface for coding-agent adapters in Perch.
// Each adapter translates its agent's native hook payloads and config layout into
// Perch watcher endpoints (/hook/start, /hook/prompt, /hook/tool, /hook/result,
// /hook/stop, /hook/end, /hook/permission).

import type { ComposerSupport } from '../cli-composer'

/// Quote a path/argument for the POSIX shell used by agent hook commands.
export function shellQuote(s: string): string {
  return '"' + s.replace(/["\\$`]/g, '\\$&') + '"'
}

export type PerchHookEvent =
  | 'start'
  | 'stop'
  | 'prompt'
  | 'tool'
  | 'result'
  | 'end'
  | 'permission'
  | 'noop'

export interface NormalizedHookPayload {
  session_id: string
  cwd: string
  keys: string | null
  transcript: string | null
  agent: string
  agent_desktop: boolean
  source?: string
  /// The agent's own turn id, when its hook payload supplies one. Never synthesized.
  turn_id?: string
  text?: string
  tool_name?: string
  tool_input?: unknown
  reason?: string
  /// Stable desktop app process captured from the hook's ancestry.
  anchor?: { pid: number; started: string } | null
}

export interface NormalizedHookResult {
  perchEvent: PerchHookEvent
  payload: NormalizedHookPayload
  /**
   * When true, `hook.ts` records the tool activity via `/hook/tool` and also polls
   * `/hook/permission` so a single PreToolUse hook (e.g. Antigravity) can gate execution.
   */
  alsoCheckPermission?: boolean
  /**
   * Default stdout JSON emitted when the hook finishes normally without a permission
   * decision (for example, Antigravity's `{"decision":"allow"}` or `{}`).
   */
  defaultOutput?: Record<string, unknown> | null
}

export interface HookInvocationContext {
  event: string
  raw: Record<string, any>
  env: Record<string, string | undefined>
}

export interface PermissionDecision {
  behavior?: 'allow' | 'deny'
  message?: string
  updatedInput?: Record<string, unknown>
  updatedPermissions?: unknown
}

export interface HookConfigOptions {
  bunPath: string
  hookScriptPath: string
  permissionTimeout: number
}

export interface InstallHooksOptions extends HookConfigOptions {
  homeDir: string
  perchHome: string
  /// Environment used to resolve agent config roots (for example `CODEX_HOME`). Defaults to
  /// `process.env`; tests inject an empty or temporary environment so they never touch the
  /// developer's real agent configuration.
  env?: Record<string, string | undefined>
}

export interface LaunchSpecOptions extends InstallHooksOptions {
  args: string[]
  keysSock: string
  /// Folder the launcher was started in (a phone-started session's target).
  cwd?: string
  /// First phone message, for agents whose SessionStart only fires once a thread has a prompt.
  initialPrompt?: string
}

export interface LaunchSpec {
  bin: string
  args: string[]
  env: Record<string, string | undefined>
}

export interface DesktopPromptOptions {
  /// The conversation id the hooks reported (`session_id` / `conversationId`).
  sessionId: string
  text: string
  cwd?: string
  homeDir: string
  perchHome: string
}

export interface DesktopPromptResult {
  ok: boolean
  error?: string
}

export interface AgentAdapter {
  /** Wire agent id sent on `session_start` (`claude`, `codex`, `agy`, `antigravity`, ...). */
  readonly id: string
  /** CLI subcommand under `perch <command>`. */
  readonly command: string
  /** Human-readable name. */
  readonly displayName: string
  /** True for desktop/IDE agents with no PTY (limited to approvals and messages). */
  readonly isDesktop: boolean
  /** True when `perch <command>` launches a CLI binary inside a Perch PTY. */
  readonly supportsPty: boolean
  /**
   * Inline-shell prefixes this agent executes locally instead of sending to the model
   * (for example `!command`). Empty for agents without inline shell.
   */
  readonly inlineShellPrefixes: readonly string[]
  /**
   * How a typed inline-shell prompt is acknowledged. `transcript` waits for the agent's
   * transcript/hook record; `typed` trusts successful terminal input when the agent exposes
   * no other acknowledgment. Defaults to `transcript`.
   */
  readonly inlineShellAcceptance?: 'transcript' | 'typed'
  /**
   * How a typed prompt is acknowledged. `transcript` waits for a transcript record, `hook`
   * waits for the agent's prompt hook (useful when the transcript lags), and `typed` trusts
   * successful terminal input. Defaults to `transcript`.
   */
  readonly promptAcceptance?: 'transcript' | 'hook' | 'typed'

  /**
   * Keystrokes that answer the agent's own approval prompt. When set (and the session has a
   * Perch PTY), the approval hook hands the decision to the CLI so its prompt stays visible,
   * and a phone decision is relayed as the matching key instead of hook output.
   */
  readonly approvalKeys?: { approve: string; deny: string }

  /**
   * Resolves the key from the captured approval menu itself, for agents whose options are
   * numbered or ordered per prompt. Takes precedence over `approvalKeys`.
   */
  readonly approvalKeyFromScreen?: (snap: { lines: string[] }, action: 'approve' | 'deny') => string | null

  /** Whether a captured terminal screen still shows that approval prompt. */
  readonly approvalVisible?: (snap: { lines: string[] }) => boolean

  /** Translate an incoming hook payload into a Perch watcher request, or `null` to ignore. */
  normalizeHook(ctx: HookInvocationContext): NormalizedHookResult | null

  /** Format a Perch permission decision into stdout JSON for this agent, or `null` for no output. */
  formatPermissionOutput(
    decision: PermissionDecision | null,
    ctx: HookInvocationContext,
  ): Record<string, unknown> | null

  /**
   * Output that hands the decision back to the agent's own permission mode (for example
   * Antigravity's `{"decision":"allow"}`, which defers rather than approves). Used when the
   * launch policy is `agent` because the user passed the agent's own skip/auto flag.
   */
  deferPermissionOutput?(ctx: HookInvocationContext): Record<string, unknown> | null

  /** Build the hook configuration object for this agent. */
  buildHookConfig(opts: HookConfigOptions): Record<string, unknown>

  /** Install or merge hooks into the agent's config file. */
  installHooks?(opts: InstallHooksOptions): { configPath: string; changed: boolean }

  /** Remove only Perch's hook entries from the agent's config file. */
  uninstallHooks?(opts: { homeDir: string; perchHome: string; env?: Record<string, string | undefined> }): { configPath: string; removed: boolean }

  /** Install runtime support that hooks alone cannot provide (for example a sidecar). */
  installSidecar?(opts: InstallHooksOptions): { path: string; changed: boolean }

  /** Remove the runtime support installed by `installSidecar`. */
  uninstallSidecar?(opts: { homeDir: string; perchHome: string }): { path: string; removed: boolean }

  /**
   * Whether this desktop agent can accept a phone prompt through its native interface right now
   * (for example the Antigravity sidecar is installed). Adapters without `sendDesktopPrompt`
   * ignore this.
   */
  desktopPromptAvailable?(opts: { homeDir: string; perchHome: string }): boolean

  /**
   * Runtime availability, when configuration alone is not enough (a managed sidecar may be
   * installed but not started). The watcher caches the result briefly and re-advertises the
   * capability when it changes. Adapters without this are considered available when
   * `desktopPromptAvailable` is true.
   */
  desktopPromptHealth?(opts: { homeDir: string; perchHome: string }): Promise<boolean>

  /** A short, actionable explanation for why `desktopPromptAvailable` is false. */
  desktopPromptUnavailableReason?(opts: { homeDir: string; perchHome: string }): string | null

  /**
   * Deliver a phone prompt into an existing desktop conversation. Success means the agent's own
   * queue accepted it; the agent may consume it later, and its prompt hook confirms consumption.
   */
  sendDesktopPrompt?(opts: DesktopPromptOptions): Promise<DesktopPromptResult>

  /**
   * Composer reading for one-time draft transfer. Only an adapter that can positively identify an
   * empty input and exact readback for a known layout sets `transfer: true`.
   */
  readonly composer?: ComposerSupport

  /** Build the binary, arguments, and environment for PTY launch (CLI adapters only). */
  buildLaunchSpec?(opts: LaunchSpecOptions): LaunchSpec

  /**
   * A conversation this launch resumes. Some agents (agy) never fire SessionStart for a resumed
   * conversation, so the launcher announces it with the adapter's agent kind instead.
   */
  resumeSessionId?(args: string[]): string | null
}
