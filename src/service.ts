// The login service runs the watcher at login: a launchd agent on macOS, a systemd --user unit on
// Linux. `perch update` re-installs it (idempotent) so a pulled checkout is what starts next login,
// and `perch restart` routes through it when it is installed so the restarted watcher stays
// supervised. Every service-manager call goes through an injected runner: tests never touch the
// real launchd or systemd.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SERVICE_LABEL = 'app.perch.watcher'
export const SYSTEMD_UNIT = 'perch'
// This checkout, not src/: the service runs <repo>/src/watcher.ts directly with Bun.
const REPO_ROOT = join(import.meta.dir, '..')

// launchd starts agents with a minimal PATH and systemd --user does not inherit the shell's.
// Agents and tmux usually live in these locations, so the service must see them too. The Bun that
// runs the service contributes its own directory (a user-local Bun is often elsewhere), and the
// two common Bun install locations are covered explicitly.
export const servicePath = (home: string, bunPath = process.execPath) =>
  [
    dirname(bunPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.local', 'bin'),
    join(home, '.bun', 'bin'),
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ].filter((p, i, all) => all.indexOf(p) === i).join(':')

export const launchAgentPath = (home = homedir()) => join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
export const userUnitPath = (home = homedir()) => join(home, '.config', 'systemd', 'user', `${SYSTEMD_UNIT}.service`)

// `out` is the command's stdout. Liveness checks (launchctl print / systemctl is-active) need it:
// their exit status alone cannot tell a running service from a loaded but dead one.
export type Runner = (argv: string[]) => { code: number; out?: string }

export interface ServiceOptions {
  platform?: NodeJS.Platform
  home?: string
  uid?: number
  bun?: string
  script?: string
  log?: string
  path?: string
  // undefined reads PERCH_HOME from the environment; null keeps the service on the default root.
  perchHome?: string | null
  // `perch service install` after an explicit uninstall: clear the opt-out marker and reinstall.
  force?: boolean
  // Delay between bootstrap attempts after a content-changed reinstall. 0 in tests.
  retryDelayMs?: number
}

interface ResolvedService {
  platform: NodeJS.Platform
  home: string
  perchHome: string | null
  bun: string
  script: string
  log: string
  path: string
}

const uid = (opts: ServiceOptions) => opts.uid ?? process.getuid?.() ?? 0

// `perch service uninstall` leaves a marker so updates and restarts do not silently reinstall the
// service the user removed. `perch service install` (force) is the explicit way back.
const serviceMarker = (perchHome: string) => join(perchHome, 'service-disabled')
export const serviceDisabled = (perchHome: string) => existsSync(serviceMarker(perchHome))

function resolveService(opts: ServiceOptions): ResolvedService {
  const home = opts.home ?? homedir()
  const perchHome = opts.perchHome === undefined ? (process.env.PERCH_HOME?.trim() || null) : (opts.perchHome || null)
  const bun = opts.bun ?? process.execPath
  return {
    platform: opts.platform ?? process.platform,
    home,
    perchHome,
    bun,
    script: opts.script ?? join(REPO_ROOT, 'src', 'watcher.ts'),
    log: opts.log ?? join(perchHome ?? join(home, '.perch'), 'watcher.log'),
    path: opts.path ?? servicePath(home, bun),
  }
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// systemd expands a bare % as a specifier; %% is a literal percent. Unit values are quoted so a
// checkout or Bun install under a directory with spaces still parses. WorkingDirectory= takes the
// rest of the line, so it must stay unquoted (quotes would become part of the path).
const systemdEscape = (s: string) => s.replace(/%/g, '%%')
const systemdQuote = (s: string) => `"${systemdEscape(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

export function servicePlist(opts: {
  label: string; bun: string; script: string; log: string; path: string
  home?: string; perchHome?: string | null
}): string {
  const environment = [
    `    <key>PATH</key><string>${xml(opts.path)}</string>`,
    ...(opts.home ? [`    <key>HOME</key><string>${xml(opts.home)}</string>`] : []),
    ...(opts.perchHome ? [`    <key>PERCH_HOME</key><string>${xml(opts.perchHome)}</string>`] : []),
  ].join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(opts.label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(opts.bun)}</string><string>${xml(opts.script)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${xml(opts.log)}</string>
  <key>StandardErrorPath</key><string>${xml(opts.log)}</string>
  <key>EnvironmentVariables</key><dict>
${environment}
  </dict>
</dict></plist>
`
}

export function systemdUnit(opts: {
  bun: string; script: string; home: string; path: string; perchHome?: string | null
}): string {
  return `[Unit]
Description=Perch watcher
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${systemdEscape(opts.home)}
Environment=${systemdQuote(`HOME=${opts.home}`)}
Environment=${systemdQuote(`PATH=${opts.path}`)}
${opts.perchHome ? `Environment=${systemdQuote(`PERCH_HOME=${opts.perchHome}`)}\n` : ''}ExecStart=${systemdQuote(opts.bun)} ${systemdQuote(opts.script)}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`
}

function writePrivate(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true })
  // The mode on writeFileSync only applies when it creates the file; an existing file keeps its
  // permissions, so force 0600 as well.
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
}

const defaultRunner: Runner = (argv) => {
  try {
    const res = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return { code: res.status ?? 1, out: res.stdout ?? '' }
  } catch {
    return { code: 1 }
  }
}

// launchd releases a booted-out job's lock a moment after `bootout` returns. A content-changed
// reinstall that bootstraps too early fails with an I/O error and would leave the watcher
// unsupervised, so retry for about a second before giving up.
const BOOTSTRAP_ATTEMPTS = 4
const BOOTSTRAP_RETRY_MS = 400
function bootstrapWithRetry(opts: ServiceOptions, file: string, run: Runner): boolean {
  for (let attempt = 1; attempt <= BOOTSTRAP_ATTEMPTS; attempt++) {
    if (run(['launchctl', 'bootstrap', `gui/${uid(opts)}`, file]).code === 0) return true
    if (attempt === BOOTSTRAP_ATTEMPTS) return false
    const delay = opts.retryDelayMs ?? BOOTSTRAP_RETRY_MS
    if (delay > 0) Bun.sleepSync(delay)
  }
  return false
}

export function installService(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  const stateHome = service.perchHome ?? join(service.home, '.perch')
  if (serviceDisabled(stateHome) && !opts.force) return false
  // The opt-out marker is cleared only after a successful install: a failed forced install keeps
  // the user's opt-out in place.
  let installed = false
  if (service.platform === 'darwin') {
    const file = launchAgentPath(service.home)
    const content = servicePlist({
      label: SERVICE_LABEL, bun: service.bun, script: service.script, log: service.log,
      path: service.path, home: service.home, perchHome: service.perchHome,
    })
    // `perch update` installs on every pull. Reloading an unchanged agent would bounce a healthy
    // watcher and drop the phone connection for nothing, so only re-bootstrap when it is unloaded.
    if (existsSync(file) && readFileSync(file, 'utf8') === content) {
      installed = run(['launchctl', 'print', `gui/${uid(opts)}/${SERVICE_LABEL}`]).code === 0
      if (!installed) installed = run(['launchctl', 'bootstrap', `gui/${uid(opts)}`, file]).code === 0
    } else {
      // Replacing an existing agent means the old job was (probably) loaded; a first install has
      // nothing to race, so it bootstraps once and fails fast.
      const replacing = existsSync(file)
      writePrivate(file, content)
      run(['launchctl', 'bootout', `gui/${uid(opts)}`, file]) // not loaded yet: failure is expected
      installed = replacing
        ? bootstrapWithRetry(opts, file, run)
        : run(['launchctl', 'bootstrap', `gui/${uid(opts)}`, file]).code === 0
    }
  } else if (service.platform === 'linux') {
    const file = userUnitPath(service.home)
    const content = systemdUnit({
      bun: service.bun, script: service.script, home: service.home,
      path: service.path, perchHome: service.perchHome,
    })
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writePrivate(file, content)
    if (run(['systemctl', '--user', 'daemon-reload']).code === 0) {
      installed = run(['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT]).code === 0
    }
  }
  if (installed && opts.force) rmSync(serviceMarker(stateHome), { force: true })
  return installed
}

function disableService(perchHome: string) {
  mkdirSync(perchHome, { recursive: true, mode: 0o700 })
  writePrivate(serviceMarker(perchHome), '')
}

export function uninstallService(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  const stateHome = service.perchHome ?? join(service.home, '.perch')
  if (service.platform === 'darwin') {
    const file = launchAgentPath(service.home)
    const removed = existsSync(file)
    if (removed) {
      run(['launchctl', 'bootout', `gui/${uid(opts)}`, file])
      rmSync(file, { force: true })
    }
    // Any explicit uninstall opts out of reinstallation, even when no file was present.
    disableService(stateHome)
    return removed
  }
  if (service.platform === 'linux') {
    const file = userUnitPath(service.home)
    const removed = existsSync(file)
    if (removed) {
      run(['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT])
      rmSync(file, { force: true })
      run(['systemctl', '--user', 'daemon-reload'])
    }
    disableService(stateHome)
    return removed
  }
  return false
}

// True when the service file exists and was restarted. False means no service is installed (or the
// manager refused); callers fall back to the detached-spawn path.
export function restartService(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  if (service.platform === 'darwin') {
    if (!existsSync(launchAgentPath(service.home))) return false
    return run(['launchctl', 'kickstart', '-k', `gui/${uid(opts)}/${SERVICE_LABEL}`]).code === 0
  }
  if (service.platform === 'linux') {
    if (!existsSync(userUnitPath(service.home))) return false
    return run(['systemctl', '--user', 'restart', SYSTEMD_UNIT]).code === 0
  }
  return false
}

// Whether the service manager reports the unit loaded AND running. A loaded job whose process died
// still exits 0 from `launchctl print`; only the pid line proves a live watcher. systemd reports
// `is-active` for units that are merely activating, so its answer must be exactly "active".
export function serviceActive(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  if (service.platform === 'darwin') {
    const res = run(['launchctl', 'print', `gui/${uid(opts)}/${SERVICE_LABEL}`])
    return res.code === 0 && /\bpid = \d+/.test(res.out ?? '')
  }
  if (service.platform === 'linux') {
    const res = run(['systemctl', '--user', 'is-active', SYSTEMD_UNIT])
    return res.code === 0 && (res.out ?? '').trim() === 'active'
  }
  return false
}

export function serviceInstalled(home = homedir()): boolean {
  return existsSync(launchAgentPath(home)) || existsSync(userUnitPath(home))
}
