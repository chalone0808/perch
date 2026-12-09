import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'

export type TrustResult = { warnings: string[] }

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try {
    writeFileSync(fd, text)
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

/// Serializes trust file read-modify-write across concurrent starts via an advisory lock file.
function withTrustLock<T>(lockDir: string, fn: () => T): T {
  mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const lockPath = join(lockDir, 'trust.lock')
  let acquired = false
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try { writeFileSync(fd, `${process.pid}\n`) } finally { closeSync(fd) }
      acquired = true
      break
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e
      // Clear a stale lock left by a crashed process.
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 30_000) unlinkSync(lockPath)
      } catch {}
      Atomics.wait(sleepBuf, 0, 0, 20)
    }
  }
  if (!acquired) throw new Error('Timed out waiting for trust lock')
  try {
    return fn()
  } finally {
    try { unlinkSync(lockPath) } catch {}
  }
}

/// Claude and Codex key project trust at the git repository root when the folder is in a repo;
/// trusting only a child folder would still show the trust dialog.
export function trustKeyFor(cwd: string): string {
  const target = realpathSync(cwd)
  const git = spawnSync('git', ['-C', target, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })
  if (git.status === 0) {
    const root = git.stdout.trim()
    if (root) {
      try { return realpathSync(root) } catch { return root }
    }
  }
  return target
}

function claudeConfigPath(home: string, env: Record<string, string | undefined>): string {
  const dir = env.CLAUDE_CONFIG_DIR?.trim()
  return dir ? join(dir, '.claude.json') : join(home, '.claude.json')
}

function ensureClaudeTrust(home: string, env: Record<string, string | undefined>, key: string): void {
  const path = claudeConfigPath(home, env)
  let data: any = {}
  if (existsSync(path)) {
    // A malformed Claude config is a hard failure: a detached session would hang on the dialog.
    data = JSON.parse(readFileSync(path, 'utf8'))
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${path} is not a JSON object`)
  // A detached first run blocks on the theme picker before SessionStart. Seed the global onboarding
  // flags when absent; an existing theme or onboarding choice is never overwritten.
  if (data.hasCompletedOnboarding !== true) data.hasCompletedOnboarding = true
  if (typeof data.theme !== 'string' || !data.theme) data.theme = 'dark'
  if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) data.projects = {}
  const current = data.projects[key]
  const project = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
  project.hasTrustDialogAccepted = true
  project.hasCompletedProjectOnboarding = true
  data.projects[key] = project
  atomicWrite(path, JSON.stringify(data, null, 2) + '\n')
}

function codexConfigPath(home: string, env: Record<string, string | undefined>): string {
  const dir = env.CODEX_HOME?.trim()
  return dir ? join(dir, 'config.toml') : join(home, '.codex', 'config.toml')
}

const PROJECT_HEADER_RE = /^\s*\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]\s*(?:#.*)?$/

function matchesProjectHeader(line: string, key: string): boolean {
  const m = PROJECT_HEADER_RE.exec(line)
  if (!m) return false
  if (m[1] !== undefined) {
    try { return JSON.parse(`"${m[1]}"`) === key } catch { return false }
  }
  return m[2] === key
}

/// Adds or updates only the `[projects."<key>"]` section, preserving comments and other keys.
export function setCodexProjectTrust(text: string, key: string): string {
  const quoted = JSON.stringify(key)
  const header = `[projects.${quoted}]`
  const lines = text.split('\n')
  const start = lines.findIndex((line) => matchesProjectHeader(line, key))
  if (start === -1) {
    const prefix = text.length && !text.endsWith('\n') ? '\n' : ''
    return `${text}${prefix}${text.length ? '\n' : ''}${header}\ntrust_level = "trusted"\n`
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) { end = i; break }
  }
  let replaced = false
  for (let i = start + 1; i < end; i++) {
    if (/^\s*trust_level\s*=/.test(lines[i]!)) {
      lines[i] = 'trust_level = "trusted"'
      replaced = true
      break
    }
  }
  if (!replaced) lines.splice(start + 1, 0, 'trust_level = "trusted"')
  return lines.join('\n')
}

function ensureCodexTrust(home: string, env: Record<string, string | undefined>, key: string): void {
  const path = codexConfigPath(home, env)
  const text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  const next = setCodexProjectTrust(text, key)
  if (next !== text) atomicWrite(path, next)
}

/// Pre-trusts a folder created under a user-configured root. Claude failure is fatal; Codex/agy
/// problems are warnings because their hooks still load and the phone can answer a local prompt.
export function ensureProjectTrust(
  agent: string,
  cwd: string,
  home: string,
  env: Record<string, string | undefined> = process.env,
): TrustResult {
  const warnings: string[] = []
  const key = trustKeyFor(cwd)
  const lockDir = env.PERCH_HOME?.trim() || join(home, '.perch')
  if (agent === 'claude') {
    withTrustLock(lockDir, () => ensureClaudeTrust(home, env, key))
  } else if (agent === 'codex') {
    try {
      withTrustLock(lockDir, () => ensureCodexTrust(home, env, key))
    } catch (e) {
      warnings.push(`Could not seed Codex trust: ${e instanceof Error ? e.message : String(e)}`)
    }
  } else if (agent === 'agy') {
    // agy attaches the folder with --add-dir; workspace trust may still prompt in some versions.
  } else {
    throw new Error(`unsupported start agent: ${agent}`)
  }
  return { warnings }
}
