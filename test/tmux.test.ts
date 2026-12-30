import { expect, test } from 'bun:test'
import {
  resolveTmux, serverArgs, sessionName, windowName,
  newSessionArgs, newWindowArgs, panePidArgs, killPaneArgs,
} from '../src/tmux'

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
  const found = resolveTmux({ PERCH_TMUX: '/opt/homebrew/bin/tmux', PATH: '/usr/bin' })
  expect(found).toBe('/opt/homebrew/bin/tmux')
})
