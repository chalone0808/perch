import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireUpdateLock, UPDATE_LOCK_STALE_MS } from '../src/update-lock'

test('only one update holds the lock at a time', () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-lock-'))
  try {
    const first = acquireUpdateLock(home)
    expect(first).not.toBeNull()
    expect(acquireUpdateLock(home)).toBeNull()
    first!.release()
    const second = acquireUpdateLock(home)
    expect(second).not.toBeNull()
    second!.release()
    expect(acquireUpdateLock(home)).not.toBeNull()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a lock left by a dead process is reclaimed', () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-lock-'))
  try {
    const lock = join(home, 'update.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 999_999_999, started: Date.now() }))
    const next = acquireUpdateLock(home)
    expect(next).not.toBeNull()
    expect(JSON.parse(readFileSync(join(home, 'update.lock', 'owner.json'), 'utf8')).pid).toBe(process.pid)
    next!.release()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a lock whose owner file is still being written is not stolen', () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-lock-'))
  try {
    const lock = join(home, 'update.lock')
    mkdirSync(lock) // the winner has created the directory but not owner.json yet
    expect(acquireUpdateLock(home)).toBeNull()
    // Once it is old enough, a crashed lock with no owner is reclaimed.
    const old = new Date(Date.now() - UPDATE_LOCK_STALE_MS - 1_000)
    utimesSync(lock, old, old)
    const next = acquireUpdateLock(home)
    expect(next).not.toBeNull()
    next!.release()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a lock older than the stale window is reclaimed even if its pid was reused', () => {
  const home = mkdtempSync(join(tmpdir(), 'perch-lock-'))
  try {
    const lock = join(home, 'update.lock')
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner.json'), JSON.stringify({
      pid: process.pid, started: Date.now() - UPDATE_LOCK_STALE_MS - 1,
    }))
    const next = acquireUpdateLock(home)
    expect(next).not.toBeNull()
    next!.release()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
