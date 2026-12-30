import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  resolveTmux, serverArgs, sessionName, windowName,
  newSessionArgs, newWindowArgs, panePidArgs, killPaneArgs, Tmux,
} from '../src/tmux'

function executable(dir: string, name = 'tmux'): string {
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\n')
  chmodSync(path, 0o755)
  return path
}

// A fake tmux binary: records the arguments it receives and fakes has-session/new-session.
function tmuxStub(dir: string, hasSession: boolean, createOk = true): string {
  const path = join(dir, 'tmux')
  writeFileSync(path, [
    '#!/bin/sh',
    `echo "$*" >> "${join(dir, 'calls')}"`,
    `if [ "$1" = "has-session" ]; then exit ${hasSession ? 0 : 1}; fi`,
    createOk
      ? 'if [ "$1" = "new-session" ]; then echo "%7"; fi'
      : 'if [ "$1" = "new-session" ]; then exit 1; fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(path, 0o755)
  return path
}

test('tmux defaults and socket args', () => {
  expect(sessionName({})).toBe('perch')
  expect(sessionName({ session: 'work' })).toBe('work')
  expect(serverArgs({})).toEqual([])
  expect(serverArgs({ socket: 'perch' })).toEqual(['-L', 'perch'])
})

test('window names lose tmux separators and control characters', () => {
  expect(windowName('demo:api\u0007')).toBe('demo_api_')
  expect(windowName('')).toBe('session')
})

test('new session/window commands are argv arrays with env-prefixed command', () => {
  const command = ['env', 'PERCH_START_REF=r1', '/usr/bin/bun', '/x/perch.ts', 'claude']
  expect(newSessionArgs({}, 'demo', '/work', command)).toEqual([
    'new-session', '-d', '-s', 'perch', '-n', 'demo', '-c', '/work',
    '-P', '-F', '#{pane_id}', ...command,
  ])
  expect(newWindowArgs({ socket: 's' }, 'demo', '/work', command)).toEqual([
    '-L', 's', 'new-window', '-d', '-t', 'perch', '-n', 'demo', '-c', '/work',
    '-P', '-F', '#{pane_id}', ...command,
  ])
})

test('pane and kill commands target the pane id', () => {
  expect(panePidArgs({}, '%3')).toEqual(['display-message', '-p', '-t', '%3', '#{pane_pid}'])
  expect(killPaneArgs({}, '%3')).toEqual(['kill-pane', '-t', '%3'])
})

test('resolveTmux honors PERCH_TMUX before PATH', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-'))
  try {
    const explicit = executable(dir, 'explicit-tmux')
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    executable(bin)
    expect(resolveTmux({ PERCH_TMUX: explicit, PATH: bin })).toBe(explicit)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveTmux finds tmux on PATH when PERCH_TMUX is unset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const tmux = executable(bin)
    expect(resolveTmux({ PATH: bin })).toBe(tmux)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveTmux ignores non-executable files and directories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-'))
  try {
    const plain = join(dir, 'plain-tmux')
    writeFileSync(plain, 'not executable')
    chmodSync(plain, 0o644)
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    mkdirSync(join(bin, 'tmux'))
    expect(resolveTmux({ PERCH_TMUX: plain, PATH: bin }, [])).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveTmux returns null when no usable tmux exists', () => {
  expect(resolveTmux({ PATH: '' }, [])).toBeNull()
})

test('ensureSession returns the created window pane and reuses an existing session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-'))
  try {
    const command = ['env', 'PERCH_START_REF=r1', '/usr/bin/bun', '/x/perch.ts', 'claude']
    const created = new Tmux(tmuxStub(dir, false), {})
    expect(created.ensureSession('/work', 'demo', command)).toBe('%7')
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
    expect(calls).toContain('has-session -t perch')
    expect(calls).toContain('new-session -d -s perch -n demo -c /work -P -F #{pane_id}')
    expect(calls).toContain('set-option -t perch destroy-unattached off')

    writeFileSync(join(dir, 'calls'), '')
    const existing = new Tmux(tmuxStub(dir, true), {})
    expect(existing.ensureSession('/work', 'demo', command)).toBeNull()
    // An existing session is left alone: no second window and no option rewrite.
    expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe('has-session -t perch\n')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ensureSession returns null when creating the session fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-tmux-'))
  try {
    const t = new Tmux(tmuxStub(dir, false, false), {})
    expect(t.ensureSession('/work', 'demo', ['/bin/true'])).toBeNull()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Tmux.run reports a missing binary instead of throwing', () => {
  const r = new Tmux(join(tmpdir(), 'perch-no-such-bin', 'tmux'), { socket: 'perch-test' })
    .run(['list-panes', '-a'])
  expect(r.code).toBe(1)
  expect(r.out).toBe('')
  expect(r.err.length).toBeGreaterThan(0)
})
