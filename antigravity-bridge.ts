#!/usr/bin/env bun
// Perch's Antigravity sidecar. Antigravity launches this file and keeps it alive; because the
// process belongs to Antigravity, `agentapi send-message --as-user` is allowed here and nowhere
// else. The Perch watcher talks to it over a private Unix socket.
//
// Keep this file standalone: `perch antigravity install` copies it into the sidecar folder, where
// imports from the Perch checkout are unavailable (and the sidecar runs sandboxed).
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const socketPath = (() => {
  const configured = process.env.PERCH_ANTIGRAVITY_SOCKET?.trim()
  if (configured) return configured
  const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR?.trim() ||
    join(process.env.HOME ?? '.', '.gemini', 'antigravity', 'sidecar_data', 'perch', 'data')
  return join(dataDir, 'perch.sock')
})()

// A crashed sidecar leaves its socket file behind; Bun cannot bind over it.
mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
try { rmSync(socketPath, { force: true }) } catch {}

const clip = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 300)

/// agentapi is a language_server wrapper and writes boot logs to stderr before its real message;
/// drop those so a failed send reports something the user can act on.
function agentapiError(stderr: string, stdout: string): string {
  const lines = (stderr || stdout).split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith('ERROR: logging before google.Init:'))
    .filter((line) => !/^[IWE]\d{4} \d\d:\d\d:\d\d/.test(line))
  return lines.join(' ').slice(0, 300)
}

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'content-type': 'application/json' } })

/// Conversation ids are opaque UUIDs. Reject anything that could be mistaken for a flag.
const validId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)

async function sendAsUser(conversationId: string, text: string): Promise<Response> {
  const bin = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || 'agentapi'
  // Antigravity points this at its language_server binary; `agentapi` is a subcommand of it.
  // A real `agentapi` executable already starts at the subcommand.
  const entry = basename(bin) === 'language_server' ? ['agentapi'] : []
  const spawnAgentapi = () => Bun.spawn([bin, ...entry, 'send-message', '--as-user', conversationId, text], {
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: process.env,
  })
  let proc: ReturnType<typeof spawnAgentapi>
  try {
    proc = spawnAgentapi()
  } catch (e) {
    return json({ ok: false, error: `could not start agentapi: ${e instanceof Error ? e.message : String(e)}` }, 503)
  }
  const timer = setTimeout(() => { try { proc.kill() } catch {} }, 30_000)
  const code = await proc.exited
  clearTimeout(timer)
  const [stderr, stdout] = await Promise.all([
    new Response(proc.stderr).text(),
    new Response(proc.stdout).text(),
  ])
  if (code === 0) return json({ ok: true })
  console.error(new Date().toISOString(), `agentapi exited ${code}:`, (stderr || stdout).slice(-2000))
  return json({ ok: false, error: agentapiError(stderr, stdout) || `agentapi exited with ${code}` }, 502)
}

const server = Bun.serve({
  unix: socketPath,
  async fetch(req) {
    const url = new URL(req.url)
    if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true })
    if (req.method !== 'POST' || url.pathname !== '/send') return json({ ok: false, error: 'not found' }, 404)
    let body: any
    try { body = await req.json() } catch { return json({ ok: false, error: 'invalid JSON' }, 400) }
    const conversationId = typeof body?.conversation_id === 'string' ? body.conversation_id : ''
    const text = typeof body?.text === 'string' ? body.text : ''
    if (!validId(conversationId)) return json({ ok: false, error: 'invalid conversation id' }, 400)
    if (!text.trim() || text.length > 1_000_000) return json({ ok: false, error: 'invalid message text' }, 400)
    try {
      return await sendAsUser(conversationId, text)
    } catch (e) {
      return json({ ok: false, error: clip(e instanceof Error ? e.message : String(e)) }, 500)
    }
  },
})
chmodSync(socketPath, 0o600) // only this user may inject prompts
console.error(new Date().toISOString(), `perch sidecar listening on ${socketPath}`)
