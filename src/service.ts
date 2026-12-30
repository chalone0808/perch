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
// Agents and tmux usually live in these locations, so the service must see them too.
export const servicePath = (home: string) =>
  `/opt/homebrew/bin:/usr/local/bin:${join(home, '.local', 'bin')}:/usr/bin:/bin:/usr/sbin:/sbin`

export const launchAgentPath = (home = homedir()) => join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`)
export const userUnitPath = (home = homedir()) => join(home, '.config', 'systemd', 'user', `${SYSTEMD_UNIT}.service`)

export type Runner = (argv: string[]) => { code: number }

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

function resolveService(opts: ServiceOptions): ResolvedService {
  const home = opts.home ?? homedir()
  const perchHome = opts.perchHome === undefined ? (process.env.PERCH_HOME?.trim() || null) : (opts.perchHome || null)
  return {
    platform: opts.platform ?? process.platform,
    home,
    perchHome,
    bun: opts.bun ?? process.execPath,
    script: opts.script ?? join(REPO_ROOT, 'src', 'watcher.ts'),
    log: opts.log ?? join(perchHome ?? join(home, '.perch'), 'watcher.log'),
    path: opts.path ?? servicePath(home),
  }
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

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
WorkingDirectory=${opts.home}
Environment=HOME=${opts.home}
Environment=PATH=${opts.path}
${opts.perchHome ? `Environment=PERCH_HOME=${opts.perchHome}\n` : ''}ExecStart=${opts.bun} ${opts.script}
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
    const res = spawnSync(argv[0], argv.slice(1), { stdio: 'ignore' })
    return { code: res.status ?? 1 }
  } catch {
    return { code: 1 }
  }
}

export function installService(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  if (service.platform === 'darwin') {
    const file = launchAgentPath(service.home)
    const content = servicePlist({
      label: SERVICE_LABEL, bun: service.bun, script: service.script, log: service.log,
      path: service.path, home: service.home, perchHome: service.perchHome,
    })
    // `perch update` installs on every pull. Reloading an unchanged agent would bounce a healthy
    // watcher and drop the phone connection for nothing, so only re-bootstrap when it is unloaded.
    if (existsSync(file) && readFileSync(file, 'utf8') === content) {
      if (run(['launchctl', 'print', `gui/${uid(opts)}/${SERVICE_LABEL}`]).code === 0) return true
      return run(['launchctl', 'bootstrap', `gui/${uid(opts)}`, file]).code === 0
    }
    writePrivate(file, content)
    run(['launchctl', 'bootout', `gui/${uid(opts)}`, file]) // not loaded yet: failure is expected
    return run(['launchctl', 'bootstrap', `gui/${uid(opts)}`, file]).code === 0
  }
  if (service.platform === 'linux') {
    const file = userUnitPath(service.home)
    const content = systemdUnit({
      bun: service.bun, script: service.script, home: service.home,
      path: service.path, perchHome: service.perchHome,
    })
    if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writePrivate(file, content)
    if (run(['systemctl', '--user', 'daemon-reload']).code !== 0) return false
    return run(['systemctl', '--user', 'enable', '--now', SYSTEMD_UNIT]).code === 0
  }
  console.error(`login service is not supported on ${service.platform}`)
  return false
}

export function uninstallService(opts: ServiceOptions = {}, run: Runner = defaultRunner): boolean {
  const service = resolveService(opts)
  if (service.platform === 'darwin') {
    const file = launchAgentPath(service.home)
    if (!existsSync(file)) return false
    run(['launchctl', 'bootout', `gui/${uid(opts)}`, file])
    rmSync(file, { force: true })
    return true
  }
  if (service.platform === 'linux') {
    const file = userUnitPath(service.home)
    if (!existsSync(file)) return false
    run(['systemctl', '--user', 'disable', '--now', SYSTEMD_UNIT])
    rmSync(file, { force: true })
    run(['systemctl', '--user', 'daemon-reload'])
    return true
  }
  console.error(`login service is not supported on ${service.platform}`)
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

export function serviceInstalled(home = homedir()): boolean {
  return existsSync(launchAgentPath(home)) || existsSync(userUnitPath(home))
}
