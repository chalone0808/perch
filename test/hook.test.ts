import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = join(import.meta.dir, '..', 'hook.ts')

const run = (event: string, payload: unknown, env: Record<string, string | undefined>) => {
  const p = Bun.spawnSync([process.execPath, hook, '--adapter', 'antigravity', event], {
    env,
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
  })
  return p.stdout.toString().trim()
}

// The approval policy is a launch-level decision: with `agent`, the hook records the activity but
// lets the agent's own permission mode decide instead of asking through Perch.
test('an agent-owned launch defers tool approvals instead of gating', async () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-hook-'))
  const env = { ...process.env, PERCH_HOME: home, PERCH_KEYS: join(home, 'keys.sock'), PERCH_AGENT: 'agy' }
  try {
    const start = {
      conversationId: 'conv-policy',
      cwd: '/x',
      transcriptPath: join(home, 'antigravity-cli', 'transcript.jsonl'),
    }
    run('start', start, env) // starts the watcher for this home
    const tool = { ...start, toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } } }
    // A normal launch at Home asks locally (Perch does not silently approve).
    expect(run('tool', tool, env)).toBe('{"decision":"ask"}')
    // The agent owns approvals when the launch says so.
    expect(run('tool', tool, { ...env, PERCH_APPROVAL_POLICY: 'agent' })).toBe('{"decision":"allow"}')
  } finally {
    try {
      const pid = Number(await Bun.file(join(home, 'watcher.pid')).text())
      if (pid > 0) process.kill(pid)
    } catch {}
    rmSync(home, { recursive: true, force: true })
  }
})
