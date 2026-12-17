// Antigravity only allows `agentapi send-message --as-user` inside a sidecar, so Perch installs a
// tiny bridge as a managed Antigravity sidecar and talks to it over a private Unix socket. The
// socket lives in the sidecar's own data directory, which Antigravity's sandbox exposes to it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const ANTIGRAVITY_SIDECAR_ID = 'perch'

export function antigravityConfigDir(homeDir: string): string {
  return join(homeDir, '.gemini', 'config')
}

export function antigravityConfigPath(homeDir: string): string {
  return join(antigravityConfigDir(homeDir), 'config.json')
}

export function antigravitySidecarDir(homeDir: string): string {
  return join(antigravityConfigDir(homeDir), 'sidecars', ANTIGRAVITY_SIDECAR_ID)
}

export function antigravitySidecarDataDir(homeDir: string): string {
  return join(homeDir, '.gemini', 'antigravity', 'sidecar_data', ANTIGRAVITY_SIDECAR_ID)
}

/// The bridge puts its socket in the sidecar's exposed data directory; the watcher uses the same
/// path. Both sides accept an explicit override for tests.
export function antigravitySidecarSocket(homeDir: string, env = process.env): string {
  const configured = env.PERCH_ANTIGRAVITY_SOCKET?.trim()
  if (configured) return configured
  return join(antigravitySidecarDataDir(homeDir), 'data', 'perch.sock')
}

function readJson(path: string): Record<string, any> {
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`refusing to overwrite non-object config: ${path}`)
  }
  return parsed
}

function sidecarEnabled(homeDir: string): boolean {
  try {
    const config = readJson(antigravityConfigPath(homeDir))
    return config.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === true
  } catch {
    return false
  }
}

function setEnabled(homeDir: string, enabled: boolean): void {
  const path = antigravityConfigPath(homeDir)
  const config = existsSync(path) ? readJson(path) : {}
  const sidecars = config.sidecars && typeof config.sidecars === 'object' && !Array.isArray(config.sidecars)
    ? { ...config.sidecars }
    : {}
  if (enabled) {
    sidecars[ANTIGRAVITY_SIDECAR_ID] = {
      ...(sidecars[ANTIGRAVITY_SIDECAR_ID] ?? {}),
      enabled: true,
    }
  } else {
    delete sidecars[ANTIGRAVITY_SIDECAR_ID]
  }
  config.sidecars = sidecars
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n')
}

export function antigravitySidecarInstalled(homeDir: string): boolean {
  return antigravitySidecarState(homeDir) === 'enabled'
}

/// Whether the sidecar was never installed, installed and enabled, or deliberately disabled.
/// An update refreshes the first two but must leave a user-disabled sidecar disabled. Explicit
/// disablement is authoritative even when the manifest is absent: a config written as
/// `{ "sidecars": { "perch": { "enabled": false } } }` must never be flipped back on by a
/// hook refresh that saw only the missing folder.
export function antigravitySidecarState(homeDir: string): 'missing' | 'enabled' | 'disabled' {
  try {
    const config = readJson(antigravityConfigPath(homeDir))
    // Explicit disablement wins even when a stale manifest is still on disk.
    if (config.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === false) return 'disabled'
  } catch { /* no config (or unreadable): fall back to the manifest */ }
  if (!existsSync(join(antigravitySidecarDir(homeDir), 'sidecar.json'))) return 'missing'
  return sidecarEnabled(homeDir) ? 'enabled' : 'disabled'
}

/// Whether the user explicitly switched the sidecar off in Antigravity's config. Unlike
/// `antigravitySidecarState`, this is true even when a stale manifest is still on disk.
export function antigravitySidecarDisabled(homeDir: string): boolean {
  try {
    const config = readJson(antigravityConfigPath(homeDir))
    return config.sidecars?.[ANTIGRAVITY_SIDECAR_ID]?.enabled === false
  } catch {
    return false
  }
}

/// Runtime availability: the manifest existing and being enabled only means Antigravity *will*
/// launch the bridge. Ask the bridge itself before advertising prompts. A short timeout keeps
/// this usable from watcher capability refreshes; callers cache it.
export async function antigravitySidecarHealth(homeDir: string, timeoutMs = 700): Promise<boolean> {
  if (antigravitySidecarState(homeDir) !== 'enabled') return false
  try {
    const res = await fetch('http://perch/health', {
      unix: antigravitySidecarSocket(homeDir),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const body = await res.json().catch(() => null) as { ok?: boolean } | null
    return body?.ok === true
  } catch {
    return false
  }
}

function bridgeSource(): string {
  return readFileSync(new URL('./antigravity-bridge.ts', import.meta.url), 'utf8')
}

/// Copies the bridge into Antigravity's sidecar folder and enables it. Antigravity discovers the
/// folder at launch; unrelated user configuration is preserved.
export function installAntigravitySidecar(opts: {
  homeDir: string
  perchHome: string
  bunPath: string
}): { path: string; changed: boolean } {
  const dir = antigravitySidecarDir(opts.homeDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const manifestPath = join(dir, 'sidecar.json')
  const bridgePath = join(dir, 'bridge.ts')
  const before = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : ''
  const manifest = {
    display_name: 'Perch',
    description: 'Lets the Perch phone app send messages into Antigravity conversations.',
    command: opts.bunPath,
    args: ['bridge.ts'],
    restart_policy: 'always',
    env: {
      PERCH_ANTIGRAVITY_SOCKET: antigravitySidecarSocket(opts.homeDir),
    },
  }
  const serialized = JSON.stringify(manifest, null, 2) + '\n'
  let changed = before !== serialized
  if (changed) writeFileSync(manifestPath, serialized)
  const source = bridgeSource()
  let previousSource = ''
  try { previousSource = readFileSync(bridgePath, 'utf8') } catch {}
  if (previousSource !== source) {
    writeFileSync(bridgePath, source)
    changed = true
  }
  // Rewriting config.json on every watcher boot churns the file (and can race Antigravity's own
  // writes). Only write when the switch is not already on.
  if (!sidecarEnabled(opts.homeDir)) {
    setEnabled(opts.homeDir, true)
    changed = true
  }
  return { path: dir, changed }
}

/// Removes the sidecar folder, its enable switch, and its socket/data. Other sidecars are untouched.
export function uninstallAntigravitySidecar(opts: { homeDir: string }): { path: string; removed: boolean } {
  const dir = antigravitySidecarDir(opts.homeDir)
  const removed = existsSync(dir)
  if (removed) rmSync(dir, { recursive: true, force: true })
  // Never create an Antigravity config just to remove our entry from it.
  try {
    if (existsSync(antigravityConfigPath(opts.homeDir))) setEnabled(opts.homeDir, false)
  } catch { /* Antigravity config is unreadable: leave it */ }
  rmSync(antigravitySidecarDataDir(opts.homeDir), { recursive: true, force: true })
  return { path: dir, removed }
}

function clipError(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/// Hands a prompt to the running sidecar. Success means agentapi accepted the message as the user.
export async function sendAntigravityPrompt(opts: {
  conversationId: string
  text: string
  homeDir: string
}): Promise<{ ok: boolean; error?: string }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(opts.conversationId)) {
    return { ok: false, error: 'This conversation has an invalid id.' }
  }
  if (!opts.text.trim()) return { ok: false, error: 'The message is empty.' }
  const sock = antigravitySidecarSocket(opts.homeDir)
  let res: Response
  try {
    res = await fetch('http://perch/send', {
      unix: sock,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: opts.conversationId, text: opts.text }),
      signal: AbortSignal.timeout(35_000),
    })
  } catch {
    return {
      ok: false,
      error: antigravitySidecarInstalled(opts.homeDir)
        ? 'The Perch Antigravity sidecar is not running; restart Antigravity and try again.'
        : 'Antigravity prompt delivery is not set up; run `perch antigravity install` and restart Antigravity.',
    }
  }
  const body = await res.json().catch(() => null) as { ok?: boolean; error?: string } | null
  if (res.ok && body?.ok !== false) return { ok: true }
  return {
    ok: false,
    error: typeof body?.error === 'string' && body.error.trim()
      ? clipError(body.error)
      : `The Antigravity sidecar answered HTTP ${res.status}.`,
  }
}
