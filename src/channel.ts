import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

export function channelForBranch(branch: string | null): string {
  if (!branch) return 'unknown'
  return branch === 'main' ? 'stable' : branch
}

export function channelBranch(arg: string): 'main' | 'beta' | null {
  if (arg === 'stable' || arg === 'main') return 'main'
  if (arg === 'beta') return 'beta'
  return null
}

export function currentBranch(repo: string): string | null {
  const p = spawnSync('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' })
  const branch = p.status === 0 ? p.stdout.trim() : ''
  return branch && branch !== 'HEAD' ? branch : null
}

type Git = (args: string[]) => { code: number; out: string; err: string }

/// Switches a shallow, single-branch install to another channel branch. The install's default
/// refspec tracks only main, so the target is fetched explicitly into its remote-tracking ref
/// and added to the fetch refspec before a tracking checkout; git refuses to track a remote ref
/// the refspec does not cover. The fetch is deliberately not `--depth 1`: fetching a moved
/// branch shallowly grafts the remote tip as another root, and the later `pull --ff-only` then
/// fails "Not possible to fast-forward". A plain fetch connects new commits to the existing
/// shallow boundary. Any failure after the switch restores the previous branch.
export function switchChannelBranch(opts: { repo: string; target: 'main' | 'beta'; git?: Git }):
  { ok: boolean; previous?: string; branch?: string; error?: string } {
  const git: Git = opts.git ?? ((args) => {
    const p = spawnSync('git', ['-C', opts.repo, ...args], { encoding: 'utf8' })
    return { code: p.status ?? 1, out: p.stdout ?? '', err: p.stderr ?? '' }
  })
  const inside = git(['rev-parse', '--is-inside-work-tree'])
  if (inside.code !== 0 || inside.out.trim() !== 'true') {
    return { ok: false, error: 'This Perch install is not a git checkout.' }
  }
  // A `--source` install is a copied tree with no .git. `git -C` walks up to an enclosing
  // repository, so a channel switch there would check out and reconfigure the PARENT repo.
  // Require the work tree's root to be this install's own directory.
  let top = ''
  let repo = ''
  try { top = realpathSync(git(['rev-parse', '--show-toplevel']).out.trim()) } catch {}
  try { repo = realpathSync(opts.repo) } catch {}
  if (!top || !repo || top !== repo) {
    return { ok: false, error: 'This Perch install is not its own git checkout.' }
  }
  const dirty = git(['status', '--porcelain', '--untracked-files=no'])
  if (dirty.out.trim()) return { ok: false, error: `The checkout has modified files:\n${dirty.out.trim()}` }
  const raw = git(['rev-parse', '--abbrev-ref', 'HEAD']).out.trim()
  const previous = raw && raw !== 'HEAD' ? raw : undefined
  const target = opts.target
  const tracking = `refs/heads/${target}:refs/remotes/origin/${target}`
  const fetch = git(['fetch', 'origin', tracking])
  if (fetch.code !== 0) return { ok: false, previous, error: fetch.err.trim() || 'fetch failed' }
  const refspecs = git(['config', '--get-all', 'remote.origin.fetch']).out
  if (!refspecs.split('\n').some((line) => line.includes(tracking))) {
    const add = git(['config', '--add', 'remote.origin.fetch', `+${tracking}`])
    if (add.code !== 0) return { ok: false, previous, error: add.err.trim() || 'failed to configure the channel fetch' }
  }
  const exists = git(['rev-parse', '--verify', '--quiet', `refs/heads/${target}`]).code === 0
  const checkout = exists
    ? git(['checkout', target])
    : git(['checkout', '-B', target, '--track', `origin/${target}`])
  if (checkout.code !== 0) {
    if (previous && previous !== target) git(['checkout', previous])
    return { ok: false, previous, error: checkout.err.trim() || 'checkout failed' }
  }
  if (exists) git(['branch', '--set-upstream-to', `origin/${target}`, target])
  const pull = git(['pull', '--ff-only'])
  if (pull.code !== 0) {
    if (previous && previous !== target) git(['checkout', previous])
    return { ok: false, previous, error: pull.err.trim() || 'pull failed' }
  }
  return { ok: true, previous, branch: target }
}
