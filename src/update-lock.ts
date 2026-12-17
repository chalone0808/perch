// One update at a time, across the `perch update` process and the running watcher. The phone's
// Update button and a terminal update can arrive together; both pull the same checkout, and a
// second restart in the middle of the first is how half-updated watchers happen.
//
// The lock is a directory: mkdir is atomic. Its owner.json lets a later process reclaim a lock
// left by a crashed update. A live owner is honored for a bounded time so a hung git process
// cannot block updates forever.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface UpdateLock {
  path: string
  release: () => void
}

export const UPDATE_LOCK_STALE_MS = 15 * 60_000

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/// Returns the lock, or null when another live update owns it.
export function acquireUpdateLock(perchHome: string, now = Date.now()): UpdateLock | null {
  const path = join(perchHome, 'update.lock')
  const ownerPath = join(path, 'owner.json')
  const take = () => {
    mkdirSync(path)
    writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, started: now }), { mode: 0o600 })
    let released = false
    return {
      path,
      release: () => {
        if (released) return
        released = true
        try { rmSync(path, { recursive: true, force: true }) } catch {}
      },
    }
  }
  try {
    return take()
  } catch {
    let pid = 0
    let started = 0
    try {
      const owner = JSON.parse(readFileSync(ownerPath, 'utf8')) as { pid?: unknown; started?: unknown }
      pid = Number(owner.pid)
      started = Number(owner.started)
    } catch {
      // The winner creates the directory and then writes owner.json. A loser that reads between
      // those two steps must not mistake the live lock for a stale one. Fall back to the
      // directory's own age and wait it out.
      try { started = statSync(path).mtimeMs } catch {}
    }
    const fresh = Number.isFinite(started) && started > 0 && now - started < UPDATE_LOCK_STALE_MS
    if (fresh && (pid === 0 || alive(pid))) return null
    try { rmSync(path, { recursive: true, force: true }) } catch { return null }
    try { return take() } catch { return null }
  }
}
