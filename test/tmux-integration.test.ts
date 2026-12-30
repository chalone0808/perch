// Real-tmux integration coverage for the phone-start path. It is opt-in by availability: the test
// is skipped when tmux is not installed. It always uses its own server (`-L perch-test`, never the
// default one), a session named for this process, and cleans up only that session.
import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Tmux, resolveTmux, serverArgs, type TmuxConfig } from '../src/tmux'
import { Watcher, matchTmuxTarget } from '../src/watcher'

const bin = resolveTmux()
const withTmux = bin ? test : test.skip

const waitFor = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await Bun.sleep(50)
  return cond()
}
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch { return false }
}

withTmux('a real tmux pane hosts a phone session through start, move and kill', async () => {
  // The session name comes from the Tmux config; a per-process name keeps concurrent runs (and
  // anything else already on the test server) untouched.
  const session = `perch-it-${process.pid}`
  const cfg: TmuxConfig = { socket: 'perch-test', session }
  const tmux = new Tmux(bin!, cfg)
  const tty = (...args: string[]) => tmux.run([...serverArgs(cfg), ...args])
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-it-'))
  const pidFile = join(dir, 'pid')
  const launcher = join(dir, 'launcher.sh')
  writeFileSync(launcher, '#!/bin/sh\necho $$ > "$PIDFILE"\nsleep 30\n')
  chmodSync(launcher, 0o755)
  // A previous crashed run may have left this process's session behind.
  tty('kill-session', '-t', session)
  try {
    const pane = tmux.ensureSession(dir, 'phone', ['env', `PIDFILE=${pidFile}`, launcher])
    expect(pane).not.toBeNull()
    expect(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '')).toBe(true)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    expect(pid).toBeGreaterThan(0)

    // The launcher process is what the keys socket is named after.
    expect(tmux.panePid(pane!)).toBe(pid)

    const keySock = join(dir, 'keys', `${pid}.sock`)
    const target = matchTmuxTarget(keySock, tmux.listPanes())
    expect(target).not.toBeNull()

    // `perch status` derives the same target from the session's keys socket.
    const w = new Watcher(':memory:', { home: dir })
    w.tmux = tmux
    w.sessionStart({ session_id: 's1', cwd: dir, keys: keySock })
    const row = (w.status({ tmux: true }).sessions as any[]).find((r) => r.id === 's1')
    expect(row.tmux).toBe(target!)

    // Moving the pane to another window and breaking it out again never restarts the launcher.
    expect(tty('new-window', '-d', '-t', session, '-n', 'other', 'sleep', '30').code).toBe(0)
    expect(tty('move-pane', '-s', pane!, '-t', `${session}:other`).code).toBe(0)
    expect(tmux.panePid(pane!)).toBe(pid)
    expect(tty('break-pane', '-s', pane!).code).toBe(0)
    expect(tmux.panePid(pane!)).toBe(pid)
    expect(matchTmuxTarget(keySock, tmux.listPanes())).not.toBeNull()

    // Closing the pane ends the launcher process (and with it the phone session).
    tmux.killPane(pane!)
    expect(await waitFor(() => !alive(pid))).toBe(true)
  } finally {
    tty('kill-session', '-t', session)
    rmSync(dir, { recursive: true, force: true })
  }
})
