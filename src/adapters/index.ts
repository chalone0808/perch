import { agyAdapter, antigravityAdapter } from './antigravity'
import { claudeAdapter } from './claude'
import { codexAdapter } from './codex'
import type { AgentAdapter } from './types'

export * from './types'
export { claudeAdapter } from './claude'
export { codexAdapter, codexHooksHint, codexHooksPath, codexHooksInstalled, resolveCodexQueueBin, resetCodexQueueCache } from './codex'
export { agyAdapter, antigravityAdapter, antigravityHooksInstalled, antigravityHooksPath } from './antigravity'
export { antigravitySidecarState } from '../antigravity-sidecar'

export const ADAPTERS: readonly AgentAdapter[] = [
  claudeAdapter,
  codexAdapter,
  agyAdapter,
  antigravityAdapter,
]

const byId = new Map<string, AgentAdapter>(ADAPTERS.map((a) => [a.id, a]))

export function getAdapter(name: string | undefined | null): AgentAdapter | null {
  if (!name) return null
  return byId.get(name.toLowerCase()) ?? null
}

/**
 * Resolves the adapter for a hook invocation:
 * explicit `--adapter <id>` > `PERCH_AGENT` env > `claude` (default for legacy hook invocations).
 */
export function resolveHookAdapter(
  explicit: string | undefined,
  env: Record<string, string | undefined> = process.env,
): AgentAdapter {
  return getAdapter(explicit) ?? getAdapter(env.PERCH_AGENT) ?? claudeAdapter
}
