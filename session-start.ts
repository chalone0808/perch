import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

export const START_AGENTS = ['claude', 'codex', 'agy'] as const
export type StartAgent = (typeof START_AGENTS)[number]

export type StartConfig = {
  enabled: boolean
  root: string | null
  agents: Partial<Record<StartAgent, string>>
}

export type StartAdvertisement = {
  enabled: true
  agents: StartAgent[]
}

const FILE = 'session-start.json'

export function startConfigPath(home: string): string {
  return join(home, FILE)
}

export function defaultStartConfig(): StartConfig {
  return { enabled: false, root: null, agents: {} }
}

function isAgent(value: unknown): value is StartAgent {
  return typeof value === 'string' && (START_AGENTS as readonly string[]).includes(value)
}

function cleanRoot(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw new Error('session root must be an absolute path')
  }
  return resolve(value)
}

/// Validates a config from disk or from the phone. Paths are resolved but not created here.
export function normalizeStartConfig(value: unknown): StartConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid session-start config')
  const raw = value as any
  const enabled = raw.enabled === true
  const root = cleanRoot(raw.root)
  const agents: Partial<Record<StartAgent, string>> = {}
  if (raw.agents && typeof raw.agents === 'object' && !Array.isArray(raw.agents)) {
    for (const [agent, entry] of Object.entries(raw.agents)) {
      if (!isAgent(agent)) continue
      const path = cleanRoot((entry as any)?.root ?? entry)
      if (path) agents[agent] = path
    }
  }
  if (enabled && !root && Object.keys(agents).length === 0) {
    throw new Error('enable remote start only after setting a session root')
  }
  return { enabled, root, agents }
}

export function readStartConfig(home: string): StartConfig {
  const path = startConfigPath(home)
  if (!existsSync(path)) return defaultStartConfig()
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  return normalizeStartConfig(parsed)
}

export function writeStartConfig(home: string, config: StartConfig): void {
  const normalized = normalizeStartConfig(config)
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = startConfigPath(home)
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(normalized, null, 2) + '\n')
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(tmp, path)
  } catch (e) {
    try { unlinkSync(tmp) } catch {}
    throw e
  }
}

export function effectiveRoot(config: StartConfig, agent: string): string | null {
  if (!config.enabled) return null
  if (!isAgent(agent)) return null
  return config.agents[agent] ?? config.root
}

export function validateSessionName(value: unknown): string {
  if (typeof value !== 'string') throw new Error('session name is required')
  const name = value.trim()
  if (!name || name.length > 128) throw new Error('session name must be 1–128 characters')
  if (name === '.' || name === '..' || name.startsWith('~') || name.startsWith('-')) {
    throw new Error('invalid session name')
  }
  if (name.includes('/') || name.includes('\\') || /[\x00-\x1f\x7f]/.test(name)) {
    throw new Error('session name cannot contain slashes or control characters')
  }
  return name
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + sep)
}

/// Resolves `<root>/<name>`, creating the root and target if needed. Rejects symlink escapes and
/// non-directory targets. No shell is involved.
export function resolveSessionTarget(root: string, name: string): string {
  if (!isAbsolute(root)) throw new Error('session root must be absolute')
  const rootPath = resolve(root)
  if (!existsSync(rootPath)) mkdirSync(rootPath, { recursive: true, mode: 0o700 })
  const rootReal = realpath(rootPath)
  if (!statSync(rootReal).isDirectory()) throw new Error('session root is not a directory')

  const target = resolve(rootReal, name)
  if (!inside(rootReal, target)) throw new Error('session path escapes the configured root')

  let ancestor = dirname(target)
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor)
  const ancestorReal = realpath(ancestor)
  if (!inside(rootReal, ancestorReal)) throw new Error('session path escapes the configured root')

  let targetStat: ReturnType<typeof lstatSync> | null = null
  try {
    targetStat = lstatSync(target)
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e
  }
  if (targetStat) {
    if (targetStat.isSymbolicLink()) throw new Error('session target cannot be a symbolic link')
    const real = realpath(target)
    if (!inside(rootReal, real) || !statSync(real).isDirectory()) {
      throw new Error('session target must be a directory inside the configured root')
    }
    return real
  }

  mkdirSync(target, { recursive: true })
  const real = realpath(target)
  if (!inside(rootReal, real) || !statSync(real).isDirectory()) {
    throw new Error('session target must be a directory inside the configured root')
  }
  return real
}

function realpath(path: string): string {
  return realpathSync(path)
}

export function startAdvertisement(config: StartConfig): StartAdvertisement | null {
  if (!config.enabled) return null
  const agents = START_AGENTS.filter((agent) => !!effectiveRoot(config, agent))
  if (!agents.length) return null
  return {
    enabled: true,
    agents: [...agents],
  }
}
