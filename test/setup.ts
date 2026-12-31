// Every test run gets private agent config roots. A developer or CI machine may export
// CODEX_HOME, CLAUDE_CONFIG_DIR or PERCH_HOME; without this preload, a test that constructs a
// watcher with a temporary home could still write hooks, project trust or watcher state into the
// real location. Production keeps honoring those variables; tests inject their own environment
// explicitly where they exercise the override.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'perch-test-home-'))
process.env.HOME = home
process.env.CODEX_HOME = join(home, 'codex')
process.env.CLAUDE_CONFIG_DIR = join(home, 'claude')
process.env.PERCH_HOME = join(home, '.perch')

// A watcher built without an explicit tmux stub still resolves the real binary on a machine that
// has one. Point it at the dedicated test socket so a future unstubbed start can never type into
// the developer's default tmux server. Restored when the test process exits.
const previousTmuxSocket = process.env.PERCH_TMUX_SOCKET
process.env.PERCH_TMUX_SOCKET = 'perch-test'
process.on('exit', () => {
  if (previousTmuxSocket === undefined) delete process.env.PERCH_TMUX_SOCKET
  else process.env.PERCH_TMUX_SOCKET = previousTmuxSocket
})

// A Codex desktop session only advertises `can_receive_prompts` (and so accepts prompts and
// composer predictions) when a `codex` CLI with `codex queue` support is found, and the resolver
// also scans the macOS app bundles. Without pinning one, a developer with the ChatGPT/Codex app
// installed and a clean CI runner exercise different code paths. This stub answers the support
// probe; a real queue attempt fails loudly like an app with no loaded thread, so a test that
// means to deliver must install its own fake via PERCH_CODEX_BIN.
const bin = join(home, 'fake-bin', 'codex')
mkdirSync(dirname(bin), { recursive: true })
writeFileSync(bin, [
  `#!${process.execPath}`,
  `if (process.argv[2] === 'queue' && process.argv[3] === '--help') { console.log('Usage: codex queue --thread <THREAD> --message <TEXT>'); process.exit(0) }`,
  `console.error('Error: thread is not loaded')`,
  `process.exit(1)`,
].join('\n') + '\n')
chmodSync(bin, 0o755)
process.env.PERCH_CODEX_BIN = bin
