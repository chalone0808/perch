#!/usr/bin/env bun
// Agent hook entry: `bun hook.ts [--adapter <claude|codex|agy|antigravity>] <start|stop|prompt|tool|result|end|permission>`
// Hook JSON arrives on stdin. Rule: never break the agent. Any failure → exit 0 with no output.
import { existsSync, openSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { basename } from 'node:path'
import { DESKTOP_APP_EXECUTABLES, HOME, SOCK } from './watcher'
import { resolveHookAdapter } from './adapters'

function parseArgs(argv: string[]): { adapterName?: string; event?: string } {
  if (argv[0] === '--adapter' && argv.length >= 3) {
    return { adapterName: argv[1], event: argv[2] }
  }
  return { event: argv[0] }
}

const { adapterName, event } = parseArgs(process.argv.slice(2))
if (!event) process.exit(0)
const adapter = resolveHookAdapter(adapterName, process.env)
// A launch can hand approval ownership back to the agent (its own skip/auto flags). The hook then
// only records activity and lets the agent's permission mode decide.
const agentOwnsApprovals = process.env.PERCH_APPROVAL_POLICY === 'agent'
const deferOutput = (ctx: { event: string; raw: Record<string, unknown>; env: Record<string, string | undefined> }) =>
  adapter.deferPermissionOutput?.(ctx) ?? null
// Antigravity's PreToolUse hook is the approval gate; a missing decision fails open there.
// If anything prevents us from producing one, ask locally instead.
const antigravityTool = event === 'tool' && (adapter.id === 'antigravity' || adapter.id === 'agy')
const failClosed = () => {
  if (!antigravityTool) return
  // The agent owns approvals for this launch: defer rather than inject a prompt the user's flag
  // explicitly removed.
  if (agentOwnsApprovals) {
    const out = deferOutput({ event, raw: {}, env: process.env })
    if (out) console.log(JSON.stringify(out))
    return
  }
  // `ask` is a gate, not a bypass: Antigravity prompts locally. Emit a literal if formatting fails
  // too, rather than leaving the tool with no decision.
  try {
    const out = adapter.formatPermissionOutput(null, { event, raw: {}, env: process.env })
    console.log(JSON.stringify(out ?? { decision: 'ask' }))
  } catch {
    console.log(JSON.stringify({ decision: 'ask' }))
  }
}
if (existsSync(`${HOME}/paused`)) { failClosed(); process.exit(0) } // pause switch: touch ~/.perch/paused

const call = async (path: string, body?: unknown, opts: { timeout?: number } = {}) => {
  const res = await fetch(`http://perch${path}`, {
    unix: SOCK,
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    // Bun's fetch closes a socket idle for 5 minutes by default; 0 disables that idle timer.
    ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
  })
  return res.json() as Promise<any>
}

// Same default as the hook timeout written by `perch claude` (7 days).
const permissionSeconds = (() => {
  const n = Number(process.env.PERCH_PERMISSION_TIMEOUT)
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 2_147_483) : 7 * 24 * 3600
})()

/// Ask in one-minute requests, reusing one request id. A lost reply, a timeout, or a watcher
/// restart just means the next request re-asks; the phone card stays the same one. After a
/// request that produced no decision, wait a jittered 1-10s before asking again.
async function permissionByPolling(req: {
  session_id: string; tool_name: unknown; tool_input: unknown; keys: string | null
}): Promise<any | null> {
  const request_id = crypto.randomUUID()
  const deadline = Date.now() + permissionSeconds * 1000
  while (Date.now() < deadline) {
    try {
      const res = await call('/hook/permission', { ...req, request_id, poll: true }, { timeout: 75_000 })
      if (res.request_id == null) return null // home: the terminal prompt handles it
      // The CLI owns the decision so its prompt stays visible; the phone card relays a key.
      if (res.defer) return null
      if (res.decision) return res.decision
      if (res.status === 'expired') return null
    } catch {}
    // The server held it for a minute and had no answer, or the request failed outright:
    // spread retries over 1-10s so a recovering watcher is not hammered.
    await Bun.sleep(1_000 + Math.floor(Math.random() * 9_001))
  }
  return null
}

async function requestPermission(req: {
  session_id: string; tool_name: unknown; tool_input: unknown; keys: string | null
}): Promise<any | null> {
  await ensureWatcher()
  let protocol = 0
  try { protocol = Number((await call('/version')).protocol) || 0 } catch {}
  if (protocol >= 3) {
    return await permissionByPolling(req)
  }
  // Older watcher: one blocking request. timeout: 0 disables Bun's 5-minute idle timer, or
  // it would close the request long before the agent's hook timeout.
  return (await call('/hook/permission', req, { timeout: 0 })).decision ?? null
}

/// A stable process anchor for a desktop session. Hook processes are short-lived; walk up past
/// shells/runtimes to the app process and record its start time too, so PID reuse is detectable.
function processAnchor(): { pid: number; started: string } | null {
  const skip = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'bun', 'node', 'perch', 'hook.ts'])
  let pid = process.ppid
  let fallback: { pid: number; started: string } | null = null
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const ppid = spawnSync('ps', ['-p', String(pid), '-o', 'ppid='], { encoding: 'utf8' })
    if (ppid.status !== 0) return fallback
    const started = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' })
    const comm = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' })
    if (started.status !== 0 || comm.status !== 0) return fallback
    const path = comm.stdout.trim()
    const name = basename(path)
    const lstart = started.stdout.trim()
    if (lstart && DESKTOP_APP_EXECUTABLES.some((app) => path.endsWith(`/${app}.app/Contents/MacOS/${app}`))) {
      return { pid, started: lstart }
    }
    if (!fallback && name && !skip.has(name) && lstart) fallback = { pid, started: lstart }
    const parent = Number(ppid.stdout.trim())
    if (!Number.isInteger(parent) || parent <= 1 || parent === pid) return fallback
    pid = parent
  }
  return fallback
}

async function ensureWatcher() {
  try { return await call('/status') } catch {}
  const log = openSync(`${HOME}/watcher.log`, 'a')
  spawn(process.execPath, [new URL('./watcher.ts', import.meta.url).pathname], { detached: true, stdio: ['ignore', log, log] }).unref()
  for (let i = 0; i < 30; i++) {
    await Bun.sleep(100)
    try { return await call('/status') } catch {}
  }
}

try {
  const raw = await Bun.stdin.json()
  const ctx = { event, raw, env: process.env }
  const normalized = adapter.normalizeHook(ctx)
  if (!normalized) { failClosed(); process.exit(0) }

  const { perchEvent, payload, alsoCheckPermission, defaultOutput } = normalized
  const { session_id, cwd, keys, transcript } = payload
  // A desktop app's hook is also its permission gate: no decision means Perch is leaving the
  // request to the app. Antigravity's `allow` hands it back to the IDE's own policy (which may
  // still prompt); a CLI without a decision keeps its own prompt instead (`ask` for Antigravity,
  // the overlay for Codex).
  const permissionOutput = (decision: any | null) =>
    decision == null && payload.agent_desktop
      ? (deferOutput(ctx) ?? adapter.formatPermissionOutput(null, ctx))
      : adapter.formatPermissionOutput(decision, ctx)

  switch (perchEvent) {
    case 'noop':
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'start':
      await ensureWatcher()
      await call('/hook/start', {
        session_id,
        cwd,
        keys,
        transcript,
        source: payload.source,
        turn_id: payload.turn_id,
        agent: payload.agent,
        agent_desktop: payload.agent_desktop,
        ...(payload.agent_desktop ? { anchor: processAnchor() } : {}),
      })
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'stop':
      await call('/hook/stop', { session_id, cwd, text: payload.text ?? '', keys, transcript, turn_id: payload.turn_id })
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'prompt':
      await call('/hook/prompt', {
        session_id, cwd, text: payload.text ?? '', keys, transcript, turn_id: payload.turn_id,
        agent: payload.agent, agent_desktop: payload.agent_desktop,
        // A desktop app may have relaunched since SessionStart; refresh a stale anchor.
        ...(payload.agent_desktop ? { anchor: processAnchor() } : {}),
      })
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'tool': {
      await call('/hook/tool', {
        session_id, cwd, tool_name: payload.tool_name, tool_input: payload.tool_input, keys, transcript,
        agent: payload.agent, agent_desktop: payload.agent_desktop,
      })
      if (alsoCheckPermission && !agentOwnsApprovals) {
        const decision = await requestPermission({
          session_id, tool_name: payload.tool_name, tool_input: payload.tool_input, keys,
        })
        const out = permissionOutput(decision)
        if (out) console.log(JSON.stringify(out))
      } else {
        const out = agentOwnsApprovals ? (deferOutput(ctx) ?? defaultOutput) : defaultOutput
        if (out) console.log(JSON.stringify(out))
      }
      break
    }
    case 'result':
      // The terminal answered an interactive dialog; close its phone card and free the queue.
      await call('/hook/result', { session_id, tool_name: payload.tool_name, keys })
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'end':
      // A desktop app's idle eviction ends the thread's runtime, not the conversation. Send the
      // app anchor too so the watcher can tell a real quit from an eviction.
      await call('/hook/end', {
        session_id, cwd, reason: payload.reason ?? 'other', keys,
        ...(payload.agent_desktop ? { anchor: processAnchor() } : {}),
      })
      if (defaultOutput) console.log(JSON.stringify(defaultOutput))
      break
    case 'permission': {
      const decision = await requestPermission({
        session_id, tool_name: payload.tool_name, tool_input: payload.tool_input, keys,
      })
      const out = permissionOutput(decision)
      if (out) console.log(JSON.stringify(out))
      break
    }
  }
} catch { failClosed() }
process.exit(0)
