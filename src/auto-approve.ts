// Per-chat approval automation. The safe level is a positive allowlist: only tool names that are
// unmistakably read-only are accepted, so a new or unknown tool always falls back to the phone.
export type AutoApproveLevel = 'off' | 'safe' | 'all'

const DB_VALUES: Record<AutoApproveLevel, number> = { off: 0, safe: 1, all: 2 }

export function parseAutoApproveLevel(value: unknown): AutoApproveLevel | null {
  return value === 'off' || value === 'safe' || value === 'all' ? value : null
}

export function autoApproveToDb(level: AutoApproveLevel): number {
  return DB_VALUES[level]
}

/// The stored tri-state. Anything unreadable (including a value written by a future version)
/// stays off rather than guessing that automation is wanted.
export function autoApproveFromDb(value: unknown): AutoApproveLevel {
  return value === 1 ? 'safe' : value === 2 ? 'all' : 'off'
}

/// Tool names vary by agent (`read_file`, `ReadFile`, `read-file`), so compare the same way for
/// every spelling: lower case with spaces, underscores and hyphens removed.
export function normalizeToolName(tool: unknown): string {
  return typeof tool === 'string' ? tool.trim().toLowerCase().replace(/[\s_-]+/g, '') : ''
}

// Exactly the read-only verbs the safe level may answer. Keep this a list of names, never a
// pattern: a tool that is not here is asked about, even if it looks harmless.
const SAFE_TOOLS = new Set([
  'read', 'view', 'glob', 'grep', 'ls', 'list', 'search', 'webfetch', 'websearch',
  'readfile', 'listdir', 'readmanyfiles', 'codebasesearch', 'fetch',
])

// Anything that can change the machine, run a process, or delegate to another agent stays manual
// in safe mode even if a future allowlist entry accidentally contains one of these words.
const DANGEROUS_PARTS = [
  'bash', 'shell', 'write', 'edit', 'patch', 'delete', 'remove',
  'execute', 'command', 'run', 'task', 'agent', 'browser',
]

/// Whether `level` may answer this request without asking the phone. `all` answers everything;
/// `safe` only answers an allowlisted read-only tool whose name carries no dangerous verb.
export function autoApprovalAllows(level: AutoApproveLevel, toolName: unknown): boolean {
  if (level === 'off') return false
  if (level === 'all') return true
  const name = normalizeToolName(toolName)
  if (!name) return false
  if (DANGEROUS_PARTS.some((part) => name.includes(part))) return false
  return SAFE_TOOLS.has(name)
}
