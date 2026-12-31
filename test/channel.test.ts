import { test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { channelForBranch, channelBranch, currentBranch, switchChannelBranch } from '../src/channel'

const run = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (p.exitCode !== 0) throw new Error(`${args.join(' ')}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function shallowFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'perch-channel-'))
  const origin = join(dir, 'origin.git')
  const seed = join(dir, 'seed')
  run(dir, 'init', '--bare', '-q', origin)
  run(dir, 'init', '-q', seed)
  run(seed, 'config', 'user.email', 't@t'); run(seed, 'config', 'user.name', 't')
  writeFileSync(join(seed, 'a.txt'), 'main\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'main')
  run(seed, 'branch', '-M', 'main'); run(seed, 'remote', 'add', 'origin', origin)
  run(seed, 'push', '-q', 'origin', 'main')
  run(seed, 'checkout', '-qb', 'beta'); writeFileSync(join(seed, 'b.txt'), 'beta\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'beta'); run(seed, 'push', '-q', 'origin', 'beta')
  const clone = join(dir, 'clone')
  run(dir, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, clone)
  return { dir, origin, seed, clone }
}

test('channel labels and arguments', () => {
  expect(channelForBranch('main')).toBe('stable')
  expect(channelForBranch('beta')).toBe('beta')
  expect(channelForBranch('feature/x')).toBe('feature/x')
  expect(channelForBranch(null)).toBe('unknown')
  expect(channelBranch('stable')).toBe('main')
  expect(channelBranch('main')).toBe('main')
  expect(channelBranch('beta')).toBe('beta')
  expect(channelBranch('nope')).toBeNull()
})

test('a shallow single-branch install can switch to beta and back', () => {
  const { clone } = shallowFixture()
  expect(currentBranch(clone)).toBe('main')
  const toBeta = switchChannelBranch({ repo: clone, target: 'beta' })
  expect(toBeta.ok).toBe(true)
  expect(currentBranch(clone)).toBe('beta')
  expect(run(clone, 'rev-parse', '--abbrev-ref', 'beta@{upstream}')).toBe('origin/beta')
  run(clone, 'pull', '--ff-only') // upstream is set, as perch update needs
  const back = switchChannelBranch({ repo: clone, target: 'main' })
  expect(back.ok).toBe(true)
  expect(currentBranch(clone)).toBe('main')
  expect(run(clone, 'rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe('origin/main')
})

test('switching back to a moved channel fast-forwards without a shallow graft', () => {
  const { seed, clone } = shallowFixture()
  expect(currentBranch(clone)).toBe('main')
  const toBeta = switchChannelBranch({ repo: clone, target: 'beta' })
  expect(toBeta.ok).toBe(true)
  const betaTip = run(seed, 'rev-parse', 'HEAD')
  expect(run(clone, 'rev-parse', 'HEAD')).toBe(betaTip)
  expect(run(clone, 'rev-parse', '--abbrev-ref', 'beta@{upstream}')).toBe('origin/beta')
  // Advance beta on origin after the local origin/beta ref exists: a depth-limited fetch now
  // grafts the new tip instead of fast-forwarding, so the switch back and forth breaks.
  writeFileSync(join(seed, 'c.txt'), 'beta2\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'beta2'); run(seed, 'push', '-q', 'origin', 'beta')
  const newTip = run(seed, 'rev-parse', 'HEAD')
  expect(switchChannelBranch({ repo: clone, target: 'main' }).ok).toBe(true)
  const again = switchChannelBranch({ repo: clone, target: 'beta' })
  expect(again.ok).toBe(true)
  expect(run(clone, 'rev-parse', 'HEAD')).toBe(newTip)
  expect(run(clone, 'rev-parse', '--abbrev-ref', 'beta@{upstream}')).toBe('origin/beta')
  run(clone, 'pull', '--ff-only') // perch update must still fast-forward after a switch
})

test('a copied install never switches the enclosing repository', () => {
  // A parent clone with a beta branch on its origin: without the guard the switch would
  // succeed against the parent (checkout beta, add a fetch refspec), not fail at the fetch.
  const dir = mkdtempSync(join(tmpdir(), 'perch-copy-parent-'))
  const origin = join(dir, 'origin.git')
  const seed = join(dir, 'seed')
  run(dir, 'init', '--bare', '-q', origin)
  run(dir, 'init', '-q', seed)
  run(seed, 'config', 'user.email', 't@t'); run(seed, 'config', 'user.name', 't')
  writeFileSync(join(seed, 'x.txt'), 'x\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'stay')
  run(seed, 'branch', '-M', 'stay'); run(seed, 'remote', 'add', 'origin', origin)
  run(seed, 'push', '-q', 'origin', 'stay')
  run(seed, 'checkout', '-qb', 'beta'); writeFileSync(join(seed, 'b.txt'), 'beta\n')
  run(seed, 'add', '.'); run(seed, 'commit', '-qm', 'beta'); run(seed, 'push', '-q', 'origin', 'beta')
  const parent = join(dir, 'parent')
  run(dir, 'clone', '-q', '--branch', 'stay', `file://${origin}`, parent)
  // A --source install is a copied tree with no .git; git -C discovers the parent instead.
  const install = join(parent, 'perch')
  mkdirSync(install)
  const configBefore = run(parent, 'config', '--local', '--list')
  const res = switchChannelBranch({ repo: install, target: 'beta' })
  expect(res.ok).toBe(false)
  expect(res.error).toContain('not its own git checkout')
  expect(currentBranch(parent)).toBe('stay')
  expect(run(parent, 'config', '--local', '--list')).toBe(configBefore)
})

test('a dirty tracked tree is refused and the branch is unchanged', () => {
  const { clone } = shallowFixture()
  writeFileSync(join(clone, 'a.txt'), 'dirty\n')
  const res = switchChannelBranch({ repo: clone, target: 'beta' })
  expect(res.ok).toBe(false)
  expect(res.error).toContain('modified')
  expect(currentBranch(clone)).toBe('main')
})

test('a pull failure restores the previous branch', () => {
  const { clone } = shallowFixture()
  const calls: string[][] = []
  const fake = (args: string[]) => {
    calls.push(args)
    if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') return { code: 0, out: 'true\n', err: '' }
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return { code: 0, out: `${clone}\n`, err: '' }
    if (args[0] === 'status') return { code: 0, out: '', err: '' }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { code: 0, out: 'main\n', err: '' }
    if (args[0] === 'fetch') return { code: 0, out: '', err: '' }
    if (args[0] === 'rev-parse' && args[1] === '--verify') return { code: 1, out: '', err: '' }
    if (args[0] === 'checkout') return { code: 0, out: '', err: '' }
    if (args[0] === 'pull') return { code: 1, out: '', err: 'diverged' }
    return { code: 0, out: '', err: '' }
  }
  const res = switchChannelBranch({ repo: clone, target: 'beta', git: fake })
  expect(res.ok).toBe(false)
  expect(res.error).toContain('diverged')
  expect(calls.some((c) => c[0] === 'checkout' && c[1] === 'main')).toBe(true)
})
