#!/usr/bin/env bun
// perch claude [args...]       start claude with phone hooks attached (this launch only)
// perch codex [args...|install|uninstall]        start Codex CLI in a Perch PTY, or install user hooks (also covers the ChatGPT app)
// perch agy [args...|install|uninstall]          start Antigravity CLI (agy) in a Perch PTY, or install user hooks
// perch antigravity [install|uninstall]          install/remove global hooks for Antigravity IDE / 2.0 (desktop, no PTY)
// perch pair <server> <code>    connect this laptop to a relay (code from the phone: Settings -> Add a Laptop)
// perch unpair                 remove this laptop from the relay (local history stays here)
// perch update                 git pull this client checkout, then reload the watcher
// perch channel [stable|beta]  show this checkout's release channel, or switch and reload
// perch restart                reload the watcher after updating perch (agents keep running)
// perch service install|uninstall|status  run the watcher at login (launchd / systemd user unit)
// perch status                 sessions, queues, presence
// perch version                client and relay versions
// perch direct pair|devices|revoke|on|off|status  local direct mode pairing and management
// perch away | home            presence: away = approvals go to the phone
// perch send <session> <text>  inject a phone message locally (testing without a server)
import { mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, openSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { HOME, SOCK, resetCursor, clearRelayKv, hasLocalPhones, readLocalConfig } from './watcher'
import { Keys, fingerprint } from './e2e'
import { encodeQR, renderQRTerminal } from './qr'
import { relayFetch } from './net'
import { acquireUpdateLock } from './update-lock'
import { planUpdate } from './update-flow'
import {
  installService, uninstallService, restartService, serviceInstalled, serviceActive, serviceDisabled,
  launchAgentPath, userUnitPath,
} from './service'
import { channelForBranch, channelBranch, currentBranch, switchChannelBranch } from './channel'
import { TerminalScreen } from './screen'
import {
  bracketedPaste, COMPOSER_PROTOCOL, ComposerTokens, readbackMatches, validateTransferText,
  type ComposerRead,
} from './cli-composer'
import { VERSION, PROTOCOL } from './version'
import { agyAdapter, antigravityAdapter, claudeAdapter, codexAdapter, codexHooksHint, type AgentAdapter } from './adapters'
import {
  START_AGENTS, startAdvertisement, startConfigPath, readStartConfig, writeStartConfig,
  type StartAgent,
} from './session-start'

const [cmd, ...args] = process.argv.slice(2)
// The checkout root, not src/: `perch update` needs the directory that owns .git.
const REPO_ROOT = join(import.meta.dir, '..')
// The OS account's home, where the login service file lives. Not the Perch state root (`HOME`
// from watcher.ts), which PERCH_HOME can move.
const osHome = () => process.env.HOME || homedir()
// Best-effort login service refresh for `perch update`. An explicit `perch service uninstall`
// leaves a marker and is respected; an unsupported platform or failed install only warns, never
// fails the update — the watcher still starts on demand.
function ensureLoginService() {
  try {
    if (installService({ home: osHome() })) console.log('login service: installed')
    else if (!serviceDisabled(HOME)) console.warn('login service: not installed; the watcher still starts on demand')
  } catch (e) {
    console.warn(`login service: not installed (${e instanceof Error ? e.message : String(e)})`)
  }
}
// How long a phone approval stays answerable. Seven days by default; override with
// PERCH_PERMISSION_TIMEOUT (seconds). JS timers top out just under 24.8 days.
const MAX_HOOK_TIMEOUT = Math.floor(2_147_483_647 / 1000)
const permissionTimeout = (() => {
  const n = Number(process.env.PERCH_PERMISSION_TIMEOUT)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_HOOK_TIMEOUT) : 7 * 24 * 3600
})()
// Keep this path stable across client layouts: it is written into agent hook configs, and
// changing it can invalidate a ChatGPT app hook trust approval. The root shim forwards to src/.
const hookScriptPath = new URL('../hook.ts', import.meta.url).pathname
const call = (path: string, body?: unknown) =>
  fetch(`http://perch${path}`, { unix: SOCK, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) })
    .then((r) => r.json())
    .catch(() => { console.error('watcher not running (it starts with the first Perch agent session)'); process.exit(1) })
const readConfig = (): any | null => {
  try { return JSON.parse(readFileSync(`${HOME}/config.json`, 'utf8')) } catch { return null }
}
const callOrNull = (path: string, body?: unknown) =>
  fetch(`http://perch${path}`, { unix: SOCK, method: body ? 'POST' : 'GET', body: body && JSON.stringify(body) })
    .then((r) => (r.ok ? r.json() : null)).catch(() => null)
// Checkpoints for the phone's update bar. A missing watcher means no phone to show them on.
const reportUpdate = (phase: string, percent: number) =>
  fetch('http://perch/update/progress', {
    unix: SOCK,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ phase, percent }),
    signal: AbortSignal.timeout(1500),
  }).catch(() => {})

switch (cmd) {
  case 'claude':
    await launchWithAdapter(claudeAdapter, args)
    break
  case 'codex':
    await handleAdapterCommand(codexAdapter, args)
    break
  case 'agy':
    await handleAdapterCommand(agyAdapter, args)
    break
  case 'antigravity':
    await handleAdapterCommand(antigravityAdapter, args)
    break
  case 'config':
    configCommand(args)
    break
  case 'restart':
    if (!(await restartWatcher())) process.exit(1)
    break
  case 'service': {
    const sub = args[0]
    const home = osHome()
    if (sub === 'install') {
      // A watcher started before the service existed is not supervised: hand it over after the
      // agent is installed. With no watcher running, RunAtLoad starts one.
      const wasRunning = existsSync(SOCK) || existsSync(`${HOME}/watcher.pid`)
      try {
        if (!installService({ home, force: true })) {
          console.error('login service: not installed')
          process.exit(1)
        }
      } catch (e) {
        console.error(`login service: not installed (${e instanceof Error ? e.message : String(e)})`)
        process.exit(1)
      }
      console.log('login service: installed')
      // The install may have started or bounced the job (a content-changed reinstall bootouts the
      // old one), so decide the handover from the state after it: skip the restart only when the
      // service is active and a watcher is actually answering. A service that is already active
      // and serving keeps its process; restarting it would only drop the phone.
      if (wasRunning && !(serviceActive({ home }) && (await callOrNull('/status')))) {
        if (!(await restartWatcher())) process.exit(1)
      }
      break
    }
    if (sub === 'uninstall') {
      try {
        if (!uninstallService({ home })) {
          // Still an explicit opt-out: updates and restarts leave the service off.
          console.log('login service: not installed; future updates will not install it')
          break
        }
      } catch (e) {
        console.error(`login service: not removed (${e instanceof Error ? e.message : String(e)})`)
        process.exit(1)
      }
      console.log('login service: uninstalled')
      break
    }
    if (sub === 'status') {
      const active = serviceActive({ home })
      const watcherRunning = existsSync(SOCK)
      console.log(JSON.stringify({
        platform: process.platform,
        installed: serviceInstalled(home),
        active,
        managed: active && watcherRunning,
        file: process.platform === 'darwin'
          ? launchAgentPath(home)
          : process.platform === 'linux' ? userUnitPath(home) : null,
        watcher_running: watcherRunning,
      }, null, 2))
      break
    }
    console.error('usage: perch service install|uninstall|status')
    process.exit(1)
  }
  case 'update': {
    // Pull the latest client into this checkout, then reload what runs from it. The relay is a
    // separate install and updates from its own repository.
    const repo = REPO_ROOT
    // Git runs asynchronously: a slow fetch must not freeze the CLI, and the watcher keeps
    // serving long-polls while a phone-triggered update is in progress.
    const git = async (...a: string[]) => {
      const p = Bun.spawn(['git', '-C', repo, ...a], { stdout: 'pipe', stderr: 'pipe' })
      const [code, out, err] = await Promise.all([
        p.exited, new Response(p.stdout).text(), new Response(p.stderr).text(),
      ])
      return { code, out, err }
    }
    const lock = acquireUpdateLock(HOME)
    if (!lock) {
      console.error('an update is already running')
      process.exit(1)
    }
    try {
      // A `--source` install is a copied tree with no .git. Without this check, git can silently
      // walk up to an unrelated parent repository and pull that instead.
      const inside = await git('rev-parse', '--is-inside-work-tree')
      if (!existsSync(`${repo}/.git`) || inside.code !== 0 || inside.out.trim() !== 'true') {
        await reportUpdate('failed', 100)
        console.error(`${repo} is not a git checkout; rerun the installer to update`)
        lock.release()
        process.exit(1)
      }
      await reportUpdate('pulling', 15)
      const before = (await git('rev-parse', 'HEAD')).out.trim()
      const pull = await git('pull', '--ff-only')
      if (pull.code !== 0) {
        await reportUpdate('failed', 100)
        console.error(`git pull failed in ${repo}:\n${pull.err.trim()}`)
        lock.release()
        process.exit(1)
      }
      const after = (await git('rev-parse', 'HEAD')).out.trim()
      if (before && before === after) {
        console.log('already up to date')
        // A fresh checkout (or a first install that failed) gets the service here too: without it,
        // nothing starts the watcher after a reboot.
        ensureLoginService()
        for (const checkpoint of planUpdate({ before, after, changed: [], hasWatcher: existsSync(SOCK) }).phases) {
          await reportUpdate(checkpoint.phase, checkpoint.percent)
        }
        break
      }
      const changed = (await git('diff', '--name-only', before, after)).out.split('\n')
      console.log((await git('log', '--oneline', `${before}..${after}`)).out.trim())
      const plan = planUpdate({ before, after, changed, hasWatcher: existsSync(SOCK) })
      for (const checkpoint of plan.phases) await reportUpdate(checkpoint.phase, checkpoint.percent)
      // Refresh the service before restarting so this update's restart goes through the process
      // the login service owns, and the pulled checkout is what starts next login.
      ensureLoginService()
      if (plan.restart && !(await restartWatcher())) await reportUpdate('failed', 100)
      console.log('running agent sessions pick up hook changes when restarted')
    } finally {
      lock.release()
    }
    break
  }
  case 'channel': {
    // Print the release channel this checkout follows, or switch branches and reload the watcher
    // into the new checkout. The update lock keeps a concurrent `perch update` from racing the
    // checkout; the lock is released before exiting so a failed switch does not wedge updates.
    const [arg] = args
    const repo = REPO_ROOT
    if (!arg) {
      // A copied source install has no .git of its own; git -C would otherwise find an
      // unrelated parent repository. Matches the watcher's guard for the same fields.
      const own = existsSync(`${repo}/.git`)
      const branch = own ? currentBranch(repo) : null
      const p = own ? Bun.spawnSync(['git', '-C', repo, 'rev-parse', '--short', 'HEAD'], { stdout: 'pipe' }) : null
      console.log(JSON.stringify({
        channel: channelForBranch(branch), branch, commit: p ? p.stdout.toString().trim() || null : null,
      }, null, 2))
      break
    }
    const target = channelBranch(arg)
    if (!target) {
      console.error('usage: perch channel [stable|beta]')
      process.exit(1)
    }
    // A copied --source install has no .git; git would walk up and switch the parent repo.
    if (!existsSync(`${repo}/.git`)) {
      console.error(`${repo} is not a git checkout; rerun the installer to switch channels`)
      process.exit(1)
    }
    const lock = acquireUpdateLock(HOME)
    if (!lock) {
      console.error('an update is already running')
      process.exit(1)
    }
    let failed = false
    try {
      const res = switchChannelBranch({ repo, target })
      if (!res.ok) {
        console.error(`channel switch failed: ${res.error}`)
        failed = true
      } else {
        const up = await restartWatcher()
        const branch = currentBranch(repo)
        const p = Bun.spawnSync(['git', '-C', repo, 'rev-parse', '--short', 'HEAD'], { stdout: 'pipe' })
        console.log(`channel ${channelForBranch(branch)} (${branch}) at ${p.stdout.toString().trim()}`)
        if (res.previous && res.previous !== target) {
          console.log('agents started before the switch keep their old code; restart them to pick up this checkout')
        }
        if (!up) failed = true
      }
    } finally { lock.release() }
    if (failed) process.exit(1)
    break
  }
  case 'status':
    console.log(JSON.stringify(await call('/status?tmux=1'), null, 2))
    break
  case 'version': {
    let local = await callOrNull('/version')
    if (!local) {
      const running = (await callOrNull('/status')) != null
      local = {
        name: 'perch',
        version: VERSION,
        protocol: PROTOCOL,
        channel: channelForBranch(existsSync(`${REPO_ROOT}/.git`) ? currentBranch(REPO_ROOT) : null),
        running,
        note: running
          ? 'the running watcher is older and does not report a version; restart it'
          : 'the watcher is not running; this is the installed client',
      }
    }
    const cfg = readConfig()
    let relay: any = null
    if (cfg?.server) {
      const server = String(cfg.server).replace(/\/$/, '')
      try {
        const res = await relayFetch(`${server}/v1/version`)
        relay = res.ok ? await res.json() : { server, error: `HTTP ${res.status}` }
      } catch (e) {
        relay = { server, error: (e as Error).message }
      }
    }
    console.log(JSON.stringify({ client: local, relay }, null, 2))
    break
  }
  case 'away':
  case 'home':
    await call('/inject', { type: 'presence', body: { away: cmd === 'away' } })
    console.log(cmd)
    break
  case 'pair': {
    const [server, code] = args
    if (!server || !code) { console.error('usage: perch pair <server url> <code>'); process.exit(1) }
    const machine = hostname()
    mkdirSync(HOME, { recursive: true, mode: 0o700 })
    const keys = Keys.load(`${HOME}/key.json`)
    const res = await relayFetch(`${server.replace(/\/$/, '')}/v1/pair`, { method: 'POST', body: JSON.stringify({ code, name: machine, pubkey: keys.pub, protocol: PROTOCOL }) })
    const out = (await res.json()) as any
    if (!res.ok || out.kind !== 'machine') { console.error('pairing failed:', out.error ?? `not a machine code (${out.kind})`); process.exit(1) }
    mkdirSync(HOME, { recursive: true, mode: 0o700 })
    // Re-pairing keeps a direct opt-out: pairing again should only replace the relay credentials.
    const previous = readConfig()
    const config: any = { server: server.replace(/\/$/, ''), token: out.token, machine }
    // The relay mints a device id per pairing; old relays don't return one (name fallback).
    if (typeof out.device_id === 'string') config.device_id = out.device_id
    if (previous?.direct === false) config.direct = false
    writeFileSync(`${HOME}/config.json`, JSON.stringify(config, null, 2), { mode: 0o600 })
    console.log(`paired as "${machine}", key ${fingerprint(keys.pub)}`)
    // Pairing creates a new relay device row with its own delivery cursor. The old watcher's
    // cursor can be ahead of everything that row has served, which silently stalls relay
    // delivery (messages then arrive only over direct). Reset it before the watcher starts.
    // A running watcher keeps the config it started with, so restart it too.
    if (existsSync(SOCK)) await restartWatcher({ resetCursorStore: true })
    else resetCursor()
    break
  }
  case 'unpair': {
    const cfg = readConfig()
    if (!cfg?.server || !cfg?.token) { console.error('not paired'); process.exit(1) }
    const server = String(cfg.server).replace(/\/$/, '')
    let res: Response
    try {
      res = await relayFetch(`${server}/v1/unpair`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
        body: '{}',
      })
    } catch (e) {
      console.error(`unpair failed: ${(e as Error).message}`)
      process.exit(1)
    }
    // A phone can revoke this computer first. The relay then answers 401, which means the token is
    // already dead: clear the local side too instead of leaving a pairing that can never sync.
    const alreadyGone = res.status === 401
    if (!res.ok && !alreadyGone) {
      const out = (await res.json().catch(() => ({}))) as any
      console.error('unpair failed:', out.error ?? `HTTP ${res.status}`)
      process.exit(1)
    }
    const keepLocal = readLocalConfig(HOME)?.enabled === true || hasLocalPhones(`${HOME}/perch.db`)
    await stopWatcher()
    rmSync(`${HOME}/config.json`, { force: true })
    if (keepLocal) {
      clearRelayKv(`${HOME}/perch.db`)
      await startWatcher()
    }
    console.log(alreadyGone
      ? 'this computer was already unpaired; local config removed'
      : `unpaired "${cfg.machine ?? hostname()}"; keys and local history stay on this computer${keepLocal ? ' (local direct mode still running)' : ''}`)
    break
  }
  case 'send':
    if (args.length < 2) { console.error('usage: perch send <session_id> <text>'); process.exit(1) }
    await call('/inject', { type: 'prompt', session_id: args[0], body: { text: args.slice(1).join(' ') } })
    console.log('queued')
    break
  case 'direct': {
    const sub = args[0]
    const cfg = readConfig()
    const localCfg = readLocalConfig(HOME)
    if (sub === 'status') {
      const status = await callOrNull('/status')
      const configured = localCfg?.enabled === true || (cfg ? cfg.direct !== false : false) || hasLocalPhones(`${HOME}/perch.db`)
      console.log(JSON.stringify({ configured, local_enabled: localCfg?.enabled ?? null, running: status?.direct ?? null }, null, 2))
      break
    }
    if (sub === 'on' || sub === 'off') {
      const enabled = sub === 'on'
      mkdirSync(HOME, { recursive: true, mode: 0o700 })
      writeFileSync(`${HOME}/local.json`, JSON.stringify({ enabled }, null, 2), { mode: 0o600 })
      if (cfg) {
        cfg.direct = enabled
        writeFileSync(`${HOME}/config.json`, JSON.stringify(cfg, null, 2), { mode: 0o600 })
      }
      const status = await callOrNull('/direct', { enabled })
      console.log(`direct ${sub}${status ? '' : ' (saved; applies when the watcher starts)'}`)
      break
    }
    if (sub === 'pair') {
      if (!(await ensureWatcher())) process.exit(1)
      const res = await fetch('http://perch/direct/pair-code', { unix: SOCK, method: 'POST', body: '{}' })
      const out = (await res.json()) as any
      if (!res.ok) { console.error('pair failed:', out.error ?? `HTTP ${res.status}`); process.exit(1) }
      console.log(renderQRTerminal(encodeQR(out.qr_url)))
      console.log('')
      console.log(`Computer:    ${out.name}`)
      console.log(`Code:        ${out.code}  (expires in 10 minutes, single-use)`)
      console.log(`Fingerprint: ${out.fingerprint}`)
      console.log(`Address:     ${(out.hosts as string[]).map((h) => `${h}:${out.port}`).join(', ') || `port ${out.port}`}`)
      break
    }
    if (sub === 'devices') {
      const out = (await call('/direct/devices')) as { devices: { name: string; pubkey: string; fingerprint: string; created: number; last_seen: number | null }[] }
      if (!out.devices.length) {
        console.log('no locally paired devices')
      } else {
        for (const d of out.devices) {
          const seen = d.last_seen ? new Date(d.last_seen).toISOString() : 'never'
          console.log(`${d.name}\t${d.fingerprint}\tlast seen ${seen}`)
        }
      }
      break
    }
    if (sub === 'revoke') {
      const target = args.slice(1).join(' ').trim()
      if (!target) { console.error('usage: perch direct revoke <name|fingerprint>'); process.exit(1) }
      const out = (await call('/direct/revoke', { target })) as { revoked: { name: string; fingerprint: string }[] }
      if (!out.revoked?.length) {
        console.error(`no locally paired device matching "${target}"`)
        process.exit(1)
      }
      for (const d of out.revoked) console.log(`revoked "${d.name}" (${d.fingerprint})`)
      break
    }
    console.error('usage: perch direct pair | devices | revoke <name|fingerprint> | on | off | status')
    process.exit(1)
  }
  default:
    console.error('usage: perch claude|codex|agy [args] | antigravity [install|uninstall] | pair <server> <code> | unpair | direct pair|devices|revoke|on|off|status | update | channel [stable|beta] | restart | service install|uninstall|status | status | version | away | home | send <session> <text>')
    process.exit(1)
}

function configCommand(cmdArgs: string[]) {
  const [sub, ...rest] = cmdArgs
  try {
    if (sub === 'show') {
      const config = readStartConfig(HOME)
      console.log(JSON.stringify({ file: startConfigPath(HOME), config, capability: startAdvertisement(config) }, null, 2))
      return
    }
    if (sub === 'start') {
      const value = rest[0]
      if (value !== 'on' && value !== 'off') throw new Error('usage: perch config start on|off')
      const config = readStartConfig(HOME)
      config.enabled = value === 'on'
      writeStartConfig(HOME, config)
      console.log(`remote session start ${config.enabled ? 'enabled' : 'disabled'}`)
      return
    }
    if (sub === 'root') {
      const agentIndex = rest.indexOf('--agent')
      const agent = agentIndex >= 0 ? rest[agentIndex + 1] : undefined
      const dir = rest.filter((_, i) => agentIndex < 0 || (i !== agentIndex && i !== agentIndex + 1))[0]
      if (!dir) throw new Error('usage: perch config root [--agent claude|codex|agy] <dir>')
      if (agent && !(START_AGENTS as readonly string[]).includes(agent)) throw new Error(`unknown agent: ${agent}`)
      const config = readStartConfig(HOME)
      if (agent) config.agents[agent as StartAgent] = dir
      else config.root = dir
      writeStartConfig(HOME, config)
      console.log(`${agent ?? 'global'} session root set to ${dir}`)
      return
    }
    throw new Error('usage: perch config show | start on|off | root [--agent <agent>] <dir>')
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
}

async function handleAdapterCommand(adapter: AgentAdapter, cmdArgs: string[]) {
  const sub = cmdArgs[0]
  if (sub === 'uninstall') {
    if (!adapter.uninstallHooks && !adapter.uninstallSidecar) {
      console.error(`${adapter.displayName} uses per-session hooks; nothing to uninstall`)
      process.exit(1)
    }
    if (adapter.uninstallHooks) {
      const res = adapter.uninstallHooks({ homeDir: homedir(), perchHome: HOME })
      console.log(res.removed ? `removed Perch hooks from ${res.configPath}` : `no Perch hooks found in ${res.configPath}`)
    }
    if (adapter.uninstallSidecar) {
      const res = adapter.uninstallSidecar({ homeDir: homedir(), perchHome: HOME })
      console.log(res.removed ? `removed the Perch sidecar from ${res.path}` : `no Perch sidecar found in ${res.path}`)
      if (res.removed) console.log('Restart Antigravity to stop the running sidecar.')
    }
    return
  }
  if (!adapter.supportsPty || sub === 'install') {
    if (!adapter.supportsPty && sub && sub !== 'install') {
      console.error(`usage: perch ${adapter.command} install|uninstall`)
      process.exit(1)
    }
    if (!adapter.installHooks) {
      console.error(`${adapter.displayName} does not support user-level hook installation`)
      process.exit(1)
    }
    let res: { configPath: string; changed: boolean }
    const installOpts = {
      homeDir: homedir(),
      perchHome: HOME,
      bunPath: process.execPath,
      hookScriptPath,
      permissionTimeout,
    }
    try {
      res = adapter.installHooks(installOpts)
    } catch (e) {
      console.error(`${adapter.displayName} hooks not installed: ${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
    if (!(await ensureWatcher())) process.exit(1)
    console.log(`${res.changed ? 'installed' : 'verified'} ${adapter.displayName} hooks in ${res.configPath}`)
    if (adapter.installSidecar) {
      try {
        const side = adapter.installSidecar(installOpts)
        console.log(`${side.changed ? 'installed' : 'verified'} the Perch sidecar in ${side.path}`)
        if (adapter.id === 'antigravity') {
          console.log('Restart Antigravity to start the Perch sidecar; until then phone messages to its chats are refused.')
        }
      } catch (e) {
        console.error(`${adapter.displayName} sidecar not installed: ${e instanceof Error ? e.message : String(e)}`)
        process.exit(1)
      }
    }
    if (adapter.id === 'codex') {
      console.log('Trust the Perch hooks the first time: Codex CLI shows them in /hooks, the ChatGPT app in app settings.')
      const hint = codexHooksHint(homedir())
      if (hint) console.error(hint)
    }
    if (adapter.isDesktop) {
      console.log('desktop sessions report approvals and messages; phone prompts use the app\'s own interface when it supports one')
    }
    return
  }
  await launchWithAdapter(adapter, cmdArgs)
}

async function launchWithAdapter(adapter: AgentAdapter, cmdArgs: string[]) {
  if (!adapter.buildLaunchSpec) {
    console.error(`${adapter.displayName} cannot be launched in a PTY`)
    process.exit(1)
  }
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  mkdirSync(`${HOME}/keys`, { recursive: true, mode: 0o700 })
  const keysSock = `${HOME}/keys/${process.pid}.sock`
  // Continue-on-laptop is only for an attached terminal with local keyboard input. A phone-started
  // (`PERCH_START_REF`) session has no local input, redirects output to a log, and must not create
  // a composer surface at all.
  // A redirected stdout means the terminal is not the user's screen: the draft would be written
  // into a log. Both directions must be real terminals before the composer surface exists.
  const attached = !process.env.PERCH_START_REF && !!process.stdin?.isTTY && !!process.stdout?.isTTY
  const composerSock = `${HOME}/keys/${process.pid}.composer.sock`
  const launcherId = `launch_${randomBytes(16).toString('base64url')}`
  const composer = adapter.composer
  let spec: ReturnType<NonNullable<AgentAdapter['buildLaunchSpec']>>
  try {
    spec = adapter.buildLaunchSpec({
      args: cmdArgs,
      homeDir: homedir(),
      perchHome: HOME,
      keysSock,
      bunPath: process.execPath,
      hookScriptPath,
      permissionTimeout,
      cwd: process.cwd(),
      ...(process.env.PERCH_START_PROMPT ? { initialPrompt: process.env.PERCH_START_PROMPT } : {}),
    })
  } catch (e) {
    console.error(`${adapter.displayName} hooks not installed: ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
  const { stdin, stdout } = process
  const view = new TerminalScreen(stdout.columns ?? 80, stdout.rows ?? 24)
  const proc = Bun.spawn([spec.bin, ...spec.args], {
    env: spec.env,
    terminal: {
      cols: stdout.columns ?? 80,
      rows: stdout.rows ?? 24,
      data: (_t, d) => { view.writeBytes(d); stdout.write(d) },
    },
  })
  const term = proc.terminal!
  // One lock covers every remote input path (legacy raw keys, menu keys, transfers). Local stdin
  // is never blocked: the person at the keyboard always owns the terminal.
  let operation: Promise<unknown> = Promise.resolve()
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = operation.then(fn, fn)
    operation = run.then(() => {}, () => {})
    return run
  }
  let protection: { requestId: string; at: number; seenDraft: boolean } | null = null
  // Increments before each local key chunk is forwarded. A token is bound to it, so a local edit
  // invalidates remote ownership even when the redraw looks the same.
  let localInput = 0
  const tokens = new ComposerTokens()

  const currentRead = (): ComposerRead => composer
    ? composer.read(view.composerGrid())
    : { state: 'unknown', layout: 'unavailable', revision: view.composerGrid().revision, text: null, reason: 'This CLI does not support draft transfer.' }

  const json = (body: unknown, status = 200) => Response.json(body, { status })
  const marked = (body: Record<string, unknown>, status = 200) => json({
    perch_composer: 1, protocol: COMPOSER_PROTOCOL, launcher: launcherId, ...body,
  }, status)

  // Protection is released only after the launcher has actually seen the transferred draft and
  // then a settled empty input. A slow redraw can still show the old empty frame for seconds after
  // the paste; releasing on that frame would let a second remote write reach the fresh draft.
  const releaseProtectionIfEmpty = (read: ComposerRead) => {
    if (!protection) return
    if (read.state === 'draft') {
      protection.seenDraft = true
      return
    }
    if (!protection.seenDraft) return
    if (Date.now() - protection.at < 1000) return
    if (read.state === 'empty') protection = null
  }

  // A short deadline from the phone. A missing, malformed or already-elapsed value is refused
  // before any local clamping; a far-future value is bounded to 15 seconds.
  const deadline = (value: unknown): number | null => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
    if (value <= Date.now()) return null
    return Math.min(value, Date.now() + 15_000)
  }

  const readBody = async (req: Request): Promise<Record<string, unknown> | null> => {
    try {
      const body = await req.json()
      return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
    } catch {
      return null
    }
  }

  const prepare = (body: Record<string, unknown>) => withLock(async () => {
    const expires = deadline(body.expires_at)
    if (!expires) return marked({ ok: false, status: 'expired', reason: 'The transfer expired before it reached the laptop.' }, 400)
    if (!attached) return marked({ ok: false, status: 'unavailable', reason: 'This session has no local keyboard input.' })
    if (!composer?.transfer) {
      return marked({ ok: false, status: 'unavailable', reason: composer?.reason ?? 'This CLI does not support draft transfer.' })
    }
    const read = currentRead()
    releaseProtectionIfEmpty(read)
    if (protection) return marked({ ok: false, status: 'conflict', reason: 'The laptop has unsent text in its input. Clear it there, then try again.' })
    if (read.state === 'draft') return marked({ ok: false, status: 'conflict', reason: 'The laptop has unsent text in its input. Clear it there, then try again.' })
    if (read.state !== 'empty') return marked({ ok: false, status: 'unavailable', reason: read.reason })
    // Bound outstanding tokens; an expired or superseded one can never authorize a write.
    const token = tokens.issue(read.revision, localInput, expires)
    return marked({
      ok: true, status: 'ready', token, revision: read.revision, local_input: localInput,
      expires_at: expires, layout: read.layout,
    })
  })

  const transfer = (body: Record<string, unknown>) => withLock(async () => {
    const expires = deadline(body.expires_at)
    if (!expires) return marked({ ok: false, status: 'expired', reason: 'The transfer expired before it reached the laptop.' }, 400)
    const requestId = typeof body.request_id === 'string' ? body.request_id : ''
    if (!requestId) return marked({ ok: false, status: 'unavailable', reason: 'The request is missing its id.' }, 400)
    const validated = validateTransferText(body.text)
    if (!validated.ok) return marked({ ok: false, status: 'unavailable', reason: validated.reason })
    if (!attached || !composer?.transfer) {
      return marked({ ok: false, status: 'unavailable', reason: composer?.reason ?? 'This session has no local keyboard input.' })
    }
    const token = typeof body.token === 'string' ? body.token : ''
    const record = tokens.consume(token) // single use, even when the preconditions below fail
    if (!record) return marked({ ok: false, status: 'conflict', reason: 'The laptop input changed before the draft arrived.' })
    if (record.expires <= Date.now()) return marked({ ok: false, status: 'expired', reason: 'The transfer expired before it reached the laptop.' })
    if (protection) return marked({ ok: false, status: 'conflict', reason: 'The laptop has unsent text in its input. Clear it there, then try again.' })
    // Everything from this check through the write is synchronous: no local key chunk or other
    // remote operation can interleave between consuming the token and pasting.
    const before = currentRead()
    if (before.state !== 'empty') {
      return marked({ ok: false, status: 'conflict', reason: 'The laptop has unsent text in its input. Clear it there, then try again.' })
    }
    if (before.revision !== record.revision || localInput !== record.localInput) {
      return marked({ ok: false, status: 'conflict', reason: 'The laptop input changed before the draft arrived.' })
    }
    protection = { requestId, at: Date.now(), seenDraft: false }
    term.write(bracketedPaste(validated.text))
    // Wait for the destination to settle, then require exact readback. A socket write alone proves
    // nothing, and a mismatch leaves both copies intact rather than retrying or rolling back.
    // Count stability only after the frame has actually changed: the first read after the write is
    // usually the old empty frame, and a slow repaint must not be mistaken for a missing paste.
    const baseRevision = before.revision
    let read = currentRead()
    let changed = read.revision !== baseRevision
    let stable = 0
    const until = Date.now() + 2500
    while (Date.now() < until) {
      await Bun.sleep(40)
      const next = currentRead()
      if (!changed) {
        if (next.revision !== baseRevision) { changed = true; read = next; stable = 0 }
        continue
      }
      if (next.revision === read.revision) stable++
      else { read = next; stable = 0 }
      if (stable >= 2) break
    }
    if (readbackMatches(read, validated.text)) {
      if (protection) protection.seenDraft = true
      return marked({ ok: true, status: 'applied', revision: read.revision })
    }
    return marked({
      ok: false, status: 'uncertain',
      reason: read.state === 'unknown' ? read.reason : 'The laptop did not show the exact draft.',
    })
  })

  const composerState = () => {
    const read = currentRead()
    releaseProtectionIfEmpty(read)
    return marked({
      ok: true,
      state: read.state,
      revision: read.revision,
      local_input: localInput,
      protected: protection != null,
      ...(read.state === 'unknown' ? { reason: read.reason } : { layout: read.layout }),
    })
  }

  // Esc before the agent does any work puts the submitted prompt back into the composer. The
  // phone message that typed it may safely be replaced by the next phone message, but only while
  // the composer still holds exactly that text: an edited or foreign draft is never touched.
  const clearEcho = (body: Record<string, unknown>) => withLock(async () => {
    const expect = typeof body.expect === 'string' ? body.expect : ''
    if (!expect) return marked({ ok: false, status: 'unavailable', reason: 'The request is missing its text.' }, 400)
    const read = currentRead()
    if (read.state === 'empty') return marked({ ok: true, cleared: true }) // already clear
    if (read.state !== 'draft') return marked({ ok: false, status: 'unavailable', reason: read.reason })
    if (read.text !== expect) {
      return marked({ ok: false, status: 'conflict', reason: 'The laptop input is not the expected message.' }, 409)
    }
    term.write('\x0c') // the agent's clear-input key; a wrong layout fails the readback below
    // Prove the composer is empty again instead of trusting the key.
    let stable = 0
    let previous = -1
    const until = Date.now() + 2000
    while (Date.now() < until) {
      await Bun.sleep(40)
      const next = currentRead()
      if (next.state === 'empty' && next.revision === previous) stable++
      else stable = 0
      previous = next.state === 'empty' ? next.revision : -1
      if (stable >= 2) return marked({ ok: true, cleared: true })
    }
    return marked({ ok: false, status: 'uncertain', reason: 'The laptop did not clear its input.' })
  })

  const keys = Bun.serve({
    unix: keysSock,
    fetch: async (req) => {
      const url = new URL(req.url)
      if (req.method === 'GET' && url.pathname === '/screen') {
        if (url.searchParams.get('composer') === '1') return composerState()
        const snap = view.snapshot()
        // A downgraded watcher must not read the protected buffer through the legacy screen.
        return Response.json(protection ? { ...snap, lines: [], protected: true } : snap)
      }
      if (req.method === 'POST' && url.pathname === '/end') {
        try { proc.kill() } catch {}
        return new Response('ok')
      }
      const data = await req.text()
      // All remote input shares the transfer's operation lock. A delayed menu key or prompt cannot
      // land between the token check and the paste, and protection refuses it once a draft exists.
      return withLock(async () => {
        if (protection) return json({ error: 'protected', reason: 'The laptop has an unsent draft.' }, 409)
        term.write(data)
        return new Response('ok')
      })
    },
  })
  // The composer surface is separate and read/write-typed; no arbitrary bytes can be typed through
  // it. Only an attached terminal exposes it.
  const composerServer = attached && composer?.transfer
    ? Bun.serve({
        unix: composerSock,
        fetch: async (req) => {
          const path = new URL(req.url).pathname
          if (req.method === 'GET' && path === '/composer') return composerState()
          if (req.method === 'POST' && path === '/draft/prepare') {
            const body = await readBody(req)
            if (!body) return marked({ ok: false, status: 'unavailable', reason: 'The request body is invalid.' }, 400)
            return prepare(body)
          }
          if (req.method === 'POST' && path === '/draft/transfer') {
            const body = await readBody(req)
            if (!body) return marked({ ok: false, status: 'unavailable', reason: 'The request body is invalid.' }, 400)
            return transfer(body)
          }
          if (req.method === 'POST' && path === '/composer/clear') {
            const body = await readBody(req)
            if (!body) return marked({ ok: false, status: 'unavailable', reason: 'The request body is invalid.' }, 400)
            return clearEcho(body)
          }
          return marked({ ok: false, status: 'unavailable', reason: 'Unknown composer operation.' }, 404)
        },
      })
    : null
  chmodSync(keysSock, 0o600) // only this user can type into the session
  if (composerServer) chmodSync(composerSock, 0o600)
  // A resumed conversation may never fire SessionStart (agy), so announce it with this adapter's
  // agent kind; otherwise the phone keeps a stale card for the same conversation (often Claude).
  const resumeId = adapter.resumeSessionId?.(cmdArgs)
  if (resumeId) {
    await ensureWatcher()
    await callOrNull('/hook/start', {
      session_id: resumeId,
      cwd: process.cwd(),
      keys: keysSock,
      agent: adapter.id,
      agent_desktop: adapter.isDesktop,
    })
  }
  if (!process.env.PERCH_START_REF && stdin) {
    if (stdin.isTTY) stdin.setRawMode(true) // pass every key through untouched, including Ctrl+C
    stdin.on('data', (d) => {
      // Count before forwarding, but never retain the bytes. Any local key invalidates a pending
      // remote token immediately, even if the screen redraw hides the edit.
      localInput++
      tokens.invalidate()
      term.write(d)
    })
  }
  stdout.on('resize', () => {
    term.resize(stdout.columns, stdout.rows)
    view.resize(stdout.columns, stdout.rows)
  })
  const code = await proc.exited
  if (stdin.isTTY) stdin.setRawMode(false)
  keys.stop(true)
  composerServer?.stop(true)
  rmSync(keysSock, { force: true })
  rmSync(composerSock, { force: true })
  process.exit(code)
}

// Wait for a starting watcher to answer on its socket (started detached or by the login service).
async function waitForWatcher(): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100)
    try {
      if ((await fetch('http://perch/status', { unix: SOCK })).ok) return true
    } catch {}
  }
  return false
}

async function startWatcher(): Promise<boolean> {
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const log = openSync(`${HOME}/watcher.log`, 'a')
  spawn(process.execPath, [new URL('./watcher.ts', import.meta.url).pathname], {
    detached: true, stdio: ['ignore', log, log],
  }).unref()
  const up = await waitForWatcher()
  if (!up) console.error(`watcher did not start; see ${HOME}/watcher.log`)
  return up
}

async function ensureWatcher(): Promise<boolean> {
  if (await callOrNull('/status')) return true
  return await startWatcher()
}

async function restartWatcher({ resetCursorStore = false } = {}) {
  // Reload the watcher after `git pull`. Agents keep running; a pending approval falls back to
  // the terminal prompt, so the command warns first.
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const status = (await fetch('http://perch/status', { unix: SOCK }).then((r) => r.json()).catch(() => null)) as any
  if (status?.pending_approvals) {
    console.error(`${status.pending_approvals} approval(s) waiting: they fall back to the terminal prompt.`)
  }
  // Make sure the login service exists before the restart so the new watcher is supervised. The
  // opt-out marker from `perch service uninstall` keeps this a no-op, and a failure (no service
  // manager, read-only home) must not block the restart: the spawn path below still works.
  try { installService({ home: osHome() }) } catch {}
  // Stop the detached instance first even when the service is installed: the service cannot start
  // a second watcher while this one holds the single-instance lock, and the wait below would then
  // see the old process and report a restart that never happened.
  await stopWatcher()
  if (resetCursorStore) resetCursor()
  // The login service owns the process when it is installed: restarting through it keeps the new
  // watcher supervised (and picks up a pulled checkout on the next launchd/systemd start too).
  const viaService = restartService({ home: osHome() })
  const up = viaService ? await waitForWatcher() : await startWatcher()
  if (!up && viaService) console.error(`watcher did not start; see ${HOME}/watcher.log`)
  if (up) console.log('watcher restarted')
  return up
}

/// Stop the running watcher, if it is ours. Agents keep running; their hooks lose the phone until
/// a new watcher starts. A stale pid (SIGKILLed watcher) is never killed because the pid can be
/// reused; only a process whose command line names watcher.ts is touched.
async function stopWatcher(): Promise<boolean> {
  const pidFile = `${HOME}/watcher.pid`
  let pid = 0
  try { pid = Number(readFileSync(pidFile, 'utf8')) } catch {}
  const isWatcher = (p: number) => {
    try { return Bun.spawnSync(['ps', '-p', String(p), '-o', 'command=']).stdout.toString().includes('watcher.ts') } catch { return false }
  }
  if (!pid || !isWatcher(pid)) {
    rmSync(`${HOME}/watcher.lock`, { recursive: true, force: true }) // stale lock would keep a new watcher from starting
    return false
  }
  try { process.kill(pid) } catch {}
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(100)
  return true
}
