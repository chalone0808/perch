import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SERVICE_LABEL, launchAgentPath, userUnitPath, servicePath,
  servicePlist, systemdUnit, installService, uninstallService, restartService, serviceInstalled,
  serviceActive, serviceDisabled,
  type Runner,
} from '../src/service'

const home = () => mkdtempSync(join(tmpdir(), 'perch-service-'))

// Records every service-manager call; `fail` decides which calls report a non-zero exit, `out`
// supplies what the command printed (liveness checks read launchctl print / systemctl is-active).
function recorder(
  fail: (argv: string[]) => boolean = () => false,
  out: (argv: string[]) => string | undefined = () => undefined,
) {
  const calls: string[][] = []
  const run: Runner = (argv) => {
    calls.push(argv)
    return { code: fail(argv) ? 1 : 0, out: out(argv) }
  }
  return { calls, run }
}

// A hermetic macOS install: paths come from a temp home, never from the real machine. `perchHome`
// defaults to null so the developer's PERCH_HOME cannot leak into the generated file.
function mac(h: string, extra: Partial<Parameters<typeof installService>[0]> = {}) {
  return {
    platform: 'darwin' as const,
    home: h,
    uid: 501,
    bun: '/opt/homebrew/bin/bun',
    script: join(h, 'app', 'src', 'watcher.ts'),
    log: join(h, '.perch', 'watcher.log'),
    perchHome: null as string | null,
    ...extra,
  }
}

function linux(h: string, extra: Partial<Parameters<typeof installService>[0]> = {}) {
  return {
    platform: 'linux' as const,
    home: h,
    bun: '/usr/local/bin/bun',
    script: join(h, 'app', 'src', 'watcher.ts'),
    log: join(h, '.perch', 'watcher.log'),
    perchHome: null as string | null,
    ...extra,
  }
}

test('launch agent carries paths and env', () => {
  const plist = servicePlist({ label: 'app.perch.watcher', bun: '/opt/homebrew/bin/bun', script: '/Users/u/.perch/app/src/watcher.ts', log: '/Users/u/.perch/watcher.log', path: '/opt/homebrew/bin:/Users/u/.local/bin:/usr/bin:/bin' })
  expect(plist).toContain('<string>/opt/homebrew/bin/bun</string>')
  expect(plist).toContain('<key>RunAtLoad</key>')
  expect(plist).toContain('<key>KeepAlive</key>')
  expect(plist).toContain('/Users/u/.local/bin')
})

test('systemd unit carries the command and restart policy', () => {
  const unit = systemdUnit({ bun: '/usr/bin/bun', script: '/home/u/.perch/app/src/watcher.ts', home: '/home/u', path: '/usr/bin:/home/u/.local/bin' })
  expect(unit).toContain('ExecStart="/usr/bin/bun" "/home/u/.perch/app/src/watcher.ts"')
  expect(unit).toContain('Restart=on-failure')
  expect(unit).toContain('WantedBy=default.target')
})

test('both service definitions carry HOME and PERCH_HOME, and escape XML', () => {
  const plist = servicePlist({
    label: SERVICE_LABEL, bun: '/bin/bun', script: '/x/a&b<c>/watcher.ts', log: '/x/watcher.log',
    path: servicePath('/h'), home: '/h', perchHome: '/h/state',
  })
  expect(plist).toContain('<key>HOME</key><string>/h</string>')
  expect(plist).toContain('<key>PERCH_HOME</key><string>/h/state</string>')
  expect(plist).toContain('/x/a&amp;b&lt;c&gt;/watcher.ts')

  const unit = systemdUnit({ bun: '/usr/bin/bun', script: '/x/watcher.ts', home: '/home/u', path: '/usr/bin:/bin', perchHome: '/home/u/state' })
  expect(unit).toContain('Environment="HOME=/home/u"')
  expect(unit).toContain('Environment="PERCH_HOME=/home/u/state"')
  // WorkingDirectory takes the rest of the line; quotes would become part of the path.
  expect(unit).toContain('WorkingDirectory=/home/u')
  expect(unit).not.toContain('WorkingDirectory="/home/u"')
})

test('systemd unit quotes paths with spaces and escapes specifiers', () => {
  const unit = systemdUnit({
    bun: '/opt/my bun/bin/bun',
    script: '/home/u a/100% repo/src/watcher.ts',
    home: '/home/u a',
    path: '/usr/bin:/home/u a/.local/bin',
  })
  expect(unit).toContain('ExecStart="/opt/my bun/bin/bun" "/home/u a/100%% repo/src/watcher.ts"')
  expect(unit).toContain('WorkingDirectory=/home/u a')
  expect(unit).not.toContain('WorkingDirectory="/home/u a"')
  expect(unit).toContain('Environment="HOME=/home/u a"')
  expect(unit).toContain('Environment="PATH=/usr/bin:/home/u a/.local/bin"')
})

test('PERCH_HOME is omitted when the perch home is the default', () => {
  const plist = servicePlist({ label: SERVICE_LABEL, bun: '/bin/bun', script: '/x/watcher.ts', log: '/x/w.log', path: '/usr/bin', home: '/h', perchHome: null })
  expect(plist).not.toContain('PERCH_HOME')
  const unit = systemdUnit({ bun: '/bin/bun', script: '/x/watcher.ts', home: '/home/u', path: '/usr/bin', perchHome: null })
  expect(unit).not.toContain('PERCH_HOME')
})

test('the service PATH finds agents, tmux and the system tools', () => {
  expect(servicePath('/Users/u', '/opt/homebrew/bin/bun')).toBe(
    '/opt/homebrew/bin:/usr/local/bin:/Users/u/.local/bin:/Users/u/.bun/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  )
  // The bun that runs the service may live outside the usual prefixes; its own directory must
  // still be on the PATH agents inherit.
  expect(servicePath('/Users/u', '/Users/u/tools/bun')).toContain('/Users/u/tools')
})

test('installService writes a private launch agent and bootstraps it', () => {
  const h = home()
  const { calls, run } = recorder()
  expect(installService(mac(h), run)).toBe(true)
  const file = launchAgentPath(h)
  const plist = readFileSync(file, 'utf8')
  expect(plist).toContain('<string>/opt/homebrew/bin/bun</string>')
  expect(plist).toContain(join(h, 'app', 'src', 'watcher.ts'))
  expect(plist).toContain(servicePath(h, '/opt/homebrew/bin/bun'))
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(calls).toEqual([
    ['launchctl', 'bootout', 'gui/501', file],
    ['launchctl', 'bootstrap', 'gui/501', file],
  ])
})

test('a failed bootout is ignored: bootstrap is what installs the agent', () => {
  const h = home()
  const { calls, run } = recorder((argv) => argv[1] === 'bootout')
  expect(installService(mac(h), run)).toBe(true)
  expect(calls.map((argv) => argv[1])).toEqual(['bootout', 'bootstrap'])
})

test('a failed first bootstrap reports the install as failed without retrying', () => {
  const h = home()
  const { calls, run } = recorder((argv) => argv[1] === 'bootstrap')
  expect(installService(mac(h), run)).toBe(false)
  // Nothing was booted out, so there is no lock-release race to wait for.
  expect(calls.filter((argv) => argv[1] === 'bootstrap')).toHaveLength(1)
})

test('a content-changed reinstall retries bootstrap while launchd releases the old job', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const file = launchAgentPath(h)
  writeFileSync(file, 'old content')
  let attempts = 0
  const { calls, run } = recorder((argv) => argv[1] === 'bootstrap' && ++attempts < 3)
  expect(installService(mac(h, { retryDelayMs: 0 }), run)).toBe(true)
  expect(calls.filter((argv) => argv[1] === 'bootstrap')).toHaveLength(3)
  expect(readFileSync(file, 'utf8')).toContain('<key>RunAtLoad</key>')
})

test('an unchanged loaded agent is left running', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const { calls, run } = recorder((argv) => argv[1] === 'bootstrap')
  expect(installService(mac(h), run)).toBe(true)
  expect(calls).toEqual([['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]])
})

test('an unchanged but unloaded agent is bootstrapped again', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const file = launchAgentPath(h)
  const { calls, run } = recorder((argv) => argv[1] === 'print')
  expect(installService(mac(h), run)).toBe(true)
  expect(calls).toEqual([
    ['launchctl', 'print', `gui/501/${SERVICE_LABEL}`],
    ['launchctl', 'bootstrap', 'gui/501', file],
  ])
})

test('installService writes a private systemd unit and enables it', () => {
  const h = home()
  const { calls, run } = recorder()
  expect(installService(linux(h), run)).toBe(true)
  const file = userUnitPath(h)
  const unit = readFileSync(file, 'utf8')
  expect(unit).toContain(`ExecStart="/usr/local/bin/bun" "${join(h, 'app', 'src', 'watcher.ts')}"`)
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(calls).toEqual([
    ['systemctl', '--user', 'daemon-reload'],
    ['systemctl', '--user', 'enable', '--now', 'perch'],
  ])
})

test('a failed daemon-reload stops the Linux install before enabling', () => {
  const h = home()
  const { calls, run } = recorder((argv) => argv.includes('daemon-reload'))
  expect(installService(linux(h), run)).toBe(false)
  expect(calls).toEqual([['systemctl', '--user', 'daemon-reload']])
})

test('installService refuses unsupported platforms without touching the system', () => {
  const h = home()
  const { calls, run } = recorder()
  expect(installService({ platform: 'win32', home: h }, run)).toBe(false)
  expect(calls).toEqual([])
  expect(existsSync(launchAgentPath(h))).toBe(false)
  expect(existsSync(userUnitPath(h))).toBe(false)
})

test('installService carries PERCH_HOME from the environment into the service', () => {
  const h = home()
  const previous = process.env.PERCH_HOME
  process.env.PERCH_HOME = '/tmp/perch-state-for-test'
  try {
    expect(installService(mac(h, { perchHome: undefined }), recorder().run)).toBe(true)
    expect(readFileSync(launchAgentPath(h), 'utf8')).toContain('<key>PERCH_HOME</key><string>/tmp/perch-state-for-test</string>')
  } finally {
    if (previous === undefined) delete process.env.PERCH_HOME
    else process.env.PERCH_HOME = previous
  }
})

test('uninstallService boots out and removes the launch agent', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const file = launchAgentPath(h)
  const { calls, run } = recorder()
  expect(uninstallService(mac(h), run)).toBe(true)
  expect(existsSync(file)).toBe(false)
  expect(calls).toEqual([['launchctl', 'bootout', 'gui/501', file]])
})

test('uninstallService opts out even when no launch agent is installed', () => {
  const h = home()
  const { calls, run } = recorder()
  expect(uninstallService(mac(h), run)).toBe(false)
  expect(calls).toEqual([])
  expect(serviceDisabled(join(h, '.perch'))).toBe(true)
})

test('uninstallService leaves an opt-out marker in the perch home', () => {
  const h = home()
  installService(mac(h), recorder().run)
  expect(uninstallService(mac(h), recorder().run)).toBe(true)
  const marker = join(h, '.perch', 'service-disabled')
  expect(existsSync(marker)).toBe(true)
  expect(statSync(marker).mode & 0o777).toBe(0o600)
  expect(serviceDisabled(join(h, '.perch'))).toBe(true)
})

test('installService ignores the opt-out marker without force', () => {
  const h = home()
  mkdirSync(join(h, '.perch'), { recursive: true })
  writeFileSync(join(h, '.perch', 'service-disabled'), '')
  const { calls, run } = recorder()
  expect(installService(mac(h), run)).toBe(false)
  expect(calls).toEqual([])
  expect(existsSync(launchAgentPath(h))).toBe(false)
})

test('installService with force clears the opt-out marker and installs', () => {
  const h = home()
  mkdirSync(join(h, '.perch'), { recursive: true })
  writeFileSync(join(h, '.perch', 'service-disabled'), '')
  const { run } = recorder()
  expect(installService(mac(h, { force: true }), run)).toBe(true)
  expect(serviceDisabled(join(h, '.perch'))).toBe(false)
  expect(existsSync(launchAgentPath(h))).toBe(true)
})

test('a failed forced install keeps the opt-out marker', () => {
  const h = home()
  mkdirSync(join(h, '.perch'), { recursive: true })
  writeFileSync(join(h, '.perch', 'service-disabled'), '')
  const { run } = recorder((argv) => argv[1] === 'bootstrap')
  expect(installService(mac(h, { force: true }), run)).toBe(false)
  expect(serviceDisabled(join(h, '.perch'))).toBe(true)
})

test('uninstallService disables and removes the systemd unit', () => {
  const h = home()
  installService(linux(h), recorder().run)
  const file = userUnitPath(h)
  const { calls, run } = recorder()
  expect(uninstallService(linux(h), run)).toBe(true)
  expect(existsSync(file)).toBe(false)
  expect(calls).toEqual([
    ['systemctl', '--user', 'disable', '--now', 'perch'],
    ['systemctl', '--user', 'daemon-reload'],
  ])
})

test('restartService kickstarts the installed launch agent', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const { calls, run } = recorder()
  expect(restartService(mac(h), run)).toBe(true)
  expect(calls).toEqual([['launchctl', 'kickstart', '-k', `gui/501/${SERVICE_LABEL}`]])
})

test('restartService reports a failed kickstart so the caller can fall back', () => {
  const h = home()
  installService(mac(h), recorder().run)
  const { run } = recorder(() => true)
  expect(restartService(mac(h), run)).toBe(false)
})

test('restartService falls back when no launch agent is installed', () => {
  const h = home()
  const { calls, run } = recorder()
  expect(restartService(mac(h), run)).toBe(false)
  expect(calls).toEqual([])
})

test('restartService restarts the systemd unit', () => {
  const h = home()
  installService(linux(h), recorder().run)
  const { calls, run } = recorder()
  expect(restartService(linux(h), run)).toBe(true)
  expect(calls).toEqual([['systemctl', '--user', 'restart', 'perch']])
})

test('serviceActive requires launchd to report a live pid', () => {
  const h = home()
  const running = recorder(() => false, () => '\tpid = 4242\n\tstate = running\n')
  expect(serviceActive(mac(h), running.run)).toBe(true)
  expect(running.calls).toEqual([['launchctl', 'print', `gui/501/${SERVICE_LABEL}`]])

  // A loaded job whose process died still exits 0 from launchctl print: not active.
  expect(serviceActive(mac(h), recorder(() => false, () => '\tstate = exited\n').run)).toBe(false)
  expect(serviceActive(mac(h), recorder(() => true, () => '\tpid = 4242\n').run)).toBe(false)
})

test('serviceActive requires systemd to answer exactly active', () => {
  const h = home()
  const running = recorder(() => false, () => 'active\n')
  expect(serviceActive(linux(h), running.run)).toBe(true)
  expect(running.calls).toEqual([['systemctl', '--user', 'is-active', 'perch']])

  expect(serviceActive(linux(h), recorder(() => false, () => 'inactive\n').run)).toBe(false)
  expect(serviceActive(linux(h), recorder(() => false, () => 'activating\n').run)).toBe(false)
  expect(serviceActive(linux(h), recorder(() => true, () => 'active\n').run)).toBe(false)
})

test('serviceActive is false on unsupported platforms without running a command', () => {
  const { calls, run } = recorder()
  expect(serviceActive({ platform: 'win32', home: home() }, run)).toBe(false)
  expect(calls).toEqual([])
})

test('serviceInstalled only reports the home it is given', () => {
  const h = home()
  expect(serviceInstalled(h)).toBe(false)
  installService(mac(h), recorder().run)
  expect(serviceInstalled(h)).toBe(true)
  expect(serviceInstalled(home())).toBe(false)
})

test('perch service status reports installed, active and managed', async () => {
  const h = home()
  const bin = join(h, 'bin')
  const perchHome = join(h, '.perch')
  mkdirSync(bin, { recursive: true })
  mkdirSync(perchHome, { recursive: true })
  // Fake service managers on PATH: the CLI subprocess must never reach the real launchd/systemd.
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nprintf "\\tpid = 4242\\n"\n')
  writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nif [ "$2" = "is-active" ]; then echo active; fi\nexit 0\n')
  chmodSync(join(bin, 'launchctl'), 0o755)
  chmodSync(join(bin, 'systemctl'), 0o755)
  // `status` only inspects these paths, so empty files stand in for a service file and a socket.
  mkdirSync(join(h, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(launchAgentPath(h), '')
  mkdirSync(join(h, '.config', 'systemd', 'user'), { recursive: true })
  writeFileSync(userUnitPath(h), '')
  writeFileSync(join(perchHome, 'watcher.sock'), '')
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'perch.ts'), 'service', 'status'], {
    env: { ...process.env, HOME: h, PERCH_HOME: perchHome, PATH: `${bin}:${process.env.PATH ?? ''}` },
    stdout: 'pipe', stderr: 'pipe',
  })
  const [code, text] = await Promise.all([proc.exited, new Response(proc.stdout).text()])
  expect(code).toBe(0)
  const status = JSON.parse(text)
  expect(status.installed).toBe(true)
  expect(status.active).toBe(true)
  expect(status.managed).toBe(true)
  expect(status.watcher_running).toBe(true)
})

test('perch service install re-checks the service before skipping the handover restart', async () => {
  const h = home()
  const bin = join(h, 'bin')
  const perchHome = join(h, '.perch')
  const calls = join(h, 'calls')
  const sock = join(perchHome, 'watcher.sock')
  const plist = launchAgentPath(h)
  mkdirSync(bin, { recursive: true })
  mkdirSync(perchHome, { recursive: true })
  // Before the install launchd (pretend) reports a live job; once the new plist exists the
  // content-changed reinstall has bounced it and no pid is reported until it is restarted.
  writeFileSync(join(bin, 'launchctl'), [
    '#!/bin/sh',
    `echo "$*" >> "${calls}"`,
    'if [ "$1" = "print" ]; then',
    `  if [ -f "${plist}" ]; then exit 1; fi`,
    '  printf "\\tpid = 4242\\n"',
    'fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(join(bin, 'launchctl'), 0o755)
  // The same state machine for the systemd branch CI runs: the pre-install check sees a live
  // service; once the unit file exists the content-changed install has bounced it and is-active
  // reports inactive until the restart.
  const unit = userUnitPath(h)
  writeFileSync(join(bin, 'systemctl'), [
    '#!/bin/sh',
    `echo "$*" >> "${calls}"`,
    'if [ "$2" = "is-active" ]; then',
    `  if [ -f "${unit}" ]; then echo inactive; exit 3; fi`,
    '  echo active',
    'fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(join(bin, 'systemctl'), 0o755)
  // A watcher is already serving on the socket.
  const server = Bun.serve({ unix: sock, fetch: () => Response.json({ ok: true }) })
  try {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'perch.ts'), 'service', 'install'], {
      env: { ...process.env, HOME: h, PERCH_HOME: perchHome, PATH: `${bin}:/usr/bin:/bin` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [code, text, err] = await Promise.all([
      proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
    ])
    expect(err).toBe('')
    expect(code).toBe(0)
    expect(text).toContain('login service: installed')
    // The pre-install state said "managed"; the install replaced the job, so the post-install
    // check must hand the running watcher over instead of skipping the restart.
    // launchd hands over with `kickstart`; systemd with `restart`.
    expect(readFileSync(calls, 'utf8')).toContain(process.platform === 'darwin' ? 'kickstart' : 'restart')
    expect(text).toContain('watcher restarted')
  } finally {
    server.stop(true)
  }
})
