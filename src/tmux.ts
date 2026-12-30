import { accessSync, constants, statSync } from 'node:fs'

export type TmuxConfig = { socket?: string; session?: string }
export const DEFAULT_TMUX_SESSION = 'perch'
export const TMUX_FALLBACKS = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']

/// A candidate must be a regular file we can execute; a stale or non-executable path is no tmux.
function usable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/// Resolve the tmux binary without assuming launchd's minimal PATH.
export function resolveTmux(
  env: Record<string, string | undefined> = process.env,
  fallbacks: readonly string[] = TMUX_FALLBACKS,
): string | null {
  const explicit = env.PERCH_TMUX
  if (explicit && usable(explicit)) return explicit
  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir) continue
    const p = `${dir}/tmux`
    if (usable(p)) return p
  }
  for (const p of fallbacks) {
    if (usable(p)) return p
  }
  return null
}

export const serverArgs = (cfg: TmuxConfig): string[] => (cfg.socket ? ['-L', cfg.socket] : [])
// A session name is the `session` part of every target (`session:window.pane`), so a colon or a
// dot inside it makes `-t <name>` parse as a window/pane target and the lookup fails. tmux accepts
// both characters at creation, so sanitize the configured name instead of letting it break.
export const sessionName = (cfg: TmuxConfig): string =>
  (cfg.session ?? '').trim().replace(/[\x00-\x1f\x7f:.]/g, '_').slice(0, 64) || DEFAULT_TMUX_SESSION
export const windowName = (name: string): string =>
  name.replace(/[\x00-\x1f\x7f:]/g, '_').slice(0, 64) || 'session'

export function newSessionArgs(cfg: TmuxConfig, window: string, cwd: string, command: string[]): string[] {
  return [...serverArgs(cfg), 'new-session', '-d', '-s', sessionName(cfg), '-n', window,
    '-c', cwd, '-P', '-F', '#{pane_id}', ...command]
}
export function newWindowArgs(cfg: TmuxConfig, window: string, cwd: string, command: string[]): string[] {
  return [...serverArgs(cfg), 'new-window', '-d', '-t', sessionName(cfg), '-n', window,
    '-c', cwd, '-P', '-F', '#{pane_id}', ...command]
}
export const panePidArgs = (cfg: TmuxConfig, pane: string): string[] =>
  [...serverArgs(cfg), 'display-message', '-p', '-t', pane, '#{pane_pid}']
export const killPaneArgs = (cfg: TmuxConfig, pane: string): string[] =>
  [...serverArgs(cfg), 'kill-pane', '-t', pane]
export const listPanesArgs = (cfg: TmuxConfig): string[] =>
  [...serverArgs(cfg), 'list-panes', '-a', '-F',
    '#{pane_id} #{pane_pid} #{session_name}:#{window_index}.#{pane_index}']

export class Tmux {
  // The failure reason from the last `run`, or null after a successful call. The watcher logs it
  // before falling back to a detached launcher, so the reason reaches watcher.log.
  lastError: string | null = null

  constructor(readonly bin: string, readonly cfg: TmuxConfig = {}, readonly timeoutMs = 5000) {}

  run(args: string[]): { code: number; out: string; err: string } {
    const label = args[0] ?? 'command'
    try {
      const p = Bun.spawnSync([this.bin, ...args], {
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: this.timeoutMs,
      })
      const out = p.stdout.toString()
      const err = p.stderr.toString()
      // A hung tmux (dead server socket, stuck config) must not hang the watcher forever.
      if ((p as { exitedDueToTimeout?: boolean }).exitedDueToTimeout) {
        this.lastError = `tmux ${label} timed out after ${this.timeoutMs}ms`
        return { code: 1, out, err: err || this.lastError }
      }
      const code = p.exitCode ?? 1
      this.lastError = code === 0 ? null : (err.trim() || `tmux ${label} exited with code ${code}`)
      return { code, out, err }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e)
      return { code: 1, out: '', err: this.lastError }
    }
  }

  hasSession(): boolean {
    return this.run([...serverArgs(this.cfg), 'has-session', '-t', sessionName(this.cfg)]).code === 0
  }

  /// Creates the detached session when it is missing and returns the pane id of its first window
  /// (which runs `command`); null when the session already existed or the create failed.
  ensureSession(cwd: string, window: string, command: string[]): string | null {
    if (this.hasSession()) return null
    const r = this.run(newSessionArgs(this.cfg, window, cwd, command))
    // A user config may destroy detached sessions; a Perch session must survive until its last
    // window closes.
    this.run([...serverArgs(this.cfg), 'set-option', '-t', sessionName(this.cfg), 'destroy-unattached', 'off'])
    if (r.code !== 0) return null
    const pane = r.out.trim()
    return /^%\d+$/.test(pane) ? pane : null
  }

  newWindow(cwd: string, window: string, command: string[]): string | null {
    const r = this.run(newWindowArgs(this.cfg, window, cwd, command))
    if (r.code !== 0) return null
    const pane = r.out.trim()
    return /^%\d+$/.test(pane) ? pane : null
  }

  panePid(pane: string): number | null {
    const r = this.run(panePidArgs(this.cfg, pane))
    const pid = Number(r.out.trim())
    return r.code === 0 && Number.isInteger(pid) && pid > 0 ? pid : null
  }

  killPane(pane: string): void { this.run(killPaneArgs(this.cfg, pane)) }

  listPanes(): { pane: string; pid: number; target: string }[] {
    const r = this.run(listPanesArgs(this.cfg))
    if (r.code !== 0) return []
    return r.out.split('\n').flatMap((line) => {
      const m = /^(%\d+) (\d+) (\S+)$/.exec(line.trim())
      return m ? [{ pane: m[1], pid: Number(m[2]), target: m[3] }] : []
    })
  }
}
