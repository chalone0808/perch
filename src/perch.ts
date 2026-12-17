#!/usr/bin/env bun
// perch claude [args...]       start claude with phone hooks attached (this launch only)
// perch codex [args...|install|uninstall]        start Codex CLI in a Perch PTY, or install user hooks (also covers the ChatGPT app)
// perch agy [args...|install|uninstall]          start Antigravity CLI (agy) in a Perch PTY, or install user hooks
// perch antigravity [install|uninstall]          install/remove global hooks for Antigravity IDE / 2.0 (desktop, no PTY)
// perch pair <server> <code>    connect this laptop to a relay (code from the phone: Settings -> Add a Laptop)
// perch unpair                 remove this laptop from the relay (local history stays here)
// perch update                 git pull this client checkout, then reload the watcher
// perch restart                reload the watcher after updating perch (agents keep running)
// perch status                 sessions, queues, presence
// perch version                client and relay versions
// perch direct pair|devices|revoke|on|off|status  local direct mode pairing and management
// perch away | home            presence: away = approvals go to the phone
// perch send <session> <text>  inject a phone message locally (testing without a server)
import { mkdirSync, writeFileSync, chmodSync, rmSync, readFileSync, openSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { HOME, SOCK, resetCursor, clearRelayKv, hasLocalPhones, readLocalConfig } from './watcher'
import { Keys, fingerprint } from './e2e'
import { encodeQR, renderQRTerminal } from './qr'
import { relayFetch } from './net'
import { acquireUpdateLock } from './update-lock'
import { planUpdate } from './update-flow'
import { TerminalScreen } from './screen'
import { VERSION, PROTOCOL } from './version'
import { agyAdapter, antigravityAdapter, claudeAdapter, codexAdapter, codexHooksHint, type AgentAdapter } from './adapters'
import {
  START_AGENTS, startAdvertisement, startConfigPath, readStartConfig, writeStartConfig,
  type StartAgent,
} from './session-start'

const [cmd, ...args] = process.argv.slice(2)
// The checkout root, not src/: `perch update` needs the directory that owns .git.
const REPO_ROOT = join(import.meta.dir, '..')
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
        for (const checkpoint of planUpdate({ before, after, changed: [], hasWatcher: existsSync(SOCK) }).phases) {
          await reportUpdate(checkpoint.phase, checkpoint.percent)
        }
        break
      }
      const changed = (await git('diff', '--name-only', before, after)).out.split('\n')
      console.log((await git('log', '--oneline', `${before}..${after}`)).out.trim())
      const plan = planUpdate({ before, after, changed, hasWatcher: existsSync(SOCK) })
      for (const checkpoint of plan.phases) await reportUpdate(checkpoint.phase, checkpoint.percent)
      if (plan.restart && !(await restartWatcher())) await reportUpdate('failed', 100)
      console.log('running agent sessions pick up hook changes when restarted')
    } finally {
      lock.release()
    }
    break
  }
  case 'status':
    console.log(JSON.stringify(await call('/status'), null, 2))
    break
  case 'version': {
    let local = await callOrNull('/version')
    if (!local) {
      const running = (await callOrNull('/status')) != null
      local = {
        name: 'perch',
        version: VERSION,
        protocol: PROTOCOL,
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
    console.error('usage: perch claude|codex|agy [args] | antigravity [install|uninstall] | pair <server> <code> | unpair | direct pair|devices|revoke|on|off|status | update | restart | status | version | away | home | send <session> <text>')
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
  const keys = Bun.serve({
    unix: keysSock,
    fetch: async (req) => {
      const path = new URL(req.url).pathname
      if (req.method === 'GET' && path === '/screen') {
        return Response.json(view.snapshot())
      }
      if (req.method === 'POST' && path === '/end') {
        try { proc.kill() } catch {}
        return new Response('ok')
      }
      term.write(await req.text())
      return new Response('ok')
    },
  })
  chmodSync(keysSock, 0o600) // only this user can type into the session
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
    stdin.on('data', (d) => term.write(d))
  }
  stdout.on('resize', () => {
    term.resize(stdout.columns, stdout.rows)
    view.resize(stdout.columns, stdout.rows)
  })
  const code = await proc.exited
  if (stdin.isTTY) stdin.setRawMode(false)
  keys.stop(true)
  rmSync(keysSock, { force: true })
  process.exit(code)
}

async function startWatcher(): Promise<boolean> {
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  const log = openSync(`${HOME}/watcher.log`, 'a')
  spawn(process.execPath, [new URL('./watcher.ts', import.meta.url).pathname], {
    detached: true, stdio: ['ignore', log, log],
  }).unref()
  for (let i = 0; i < 50; i++) {
    await Bun.sleep(100)
    try {
      if ((await fetch('http://perch/status', { unix: SOCK })).ok) return true
    } catch {}
  }
  console.error(`watcher did not start; see ${HOME}/watcher.log`)
  return false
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
  await stopWatcher()
  if (resetCursorStore) resetCursor()
  const up = await startWatcher()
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
