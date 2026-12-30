// Every test run gets private agent config roots. A developer or CI machine may export
// CODEX_HOME, CLAUDE_CONFIG_DIR or PERCH_HOME; without this preload, a test that constructs a
// watcher with a temporary home could still write hooks, project trust or watcher state into the
// real location. Production keeps honoring those variables; tests inject their own environment
// explicitly where they exercise the override.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
