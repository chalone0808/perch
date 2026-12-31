# Perch client

Perch gives the Perch iOS app a mailbox to coding agents on your computers. It
is agent-agnostic: the relay only stores and forwards messages, and this client
supplies the adapter. Adapters for Claude Code, Codex, Antigravity CLI (`agy`),
and Antigravity IDE are included; other agents can be added without changing the
relay.

The phone and each computer exchange messages through a small relay; message
bodies are end-to-end encrypted, so the relay stores and forwards sealed
envelopes it cannot read.

This repository contains the laptop client. The relay is in the
`chalone0808/perch-relay` repository. The iOS app is not in this repository.

The client code is under `src/`; its tests are in `test/`. The root `perch.ts`,
`hook.ts`, and `watcher.ts` are small compatibility shims for installs that were
updated in place, so old absolute hook paths and the previous updater keep
working.

The client needs [Bun](https://bun.sh) and the agent you want to use on `PATH`
([Claude Code](https://claude.com/claude-code), Codex, or Antigravity).

## Agents

| Agent | Start | Hooks |
| --- | --- | --- |
| Claude Code | `perch claude [flags]` | per-launch `~/.perch/hooks.json` |
| Codex CLI | `perch codex [args]` | merged into `~/.codex/hooks.json` |
| ChatGPT app | `perch codex install` | user-level `~/.codex/hooks.json` |
| Antigravity CLI (`agy`) | `perch agy [args]` | merged into `~/.gemini/config/hooks.json` |
| Antigravity IDE | `perch antigravity install` | user-level `~/.gemini/config/hooks.json` + Perch sidecar |

CLI agents run in a Perch PTY so the phone can type messages and drive terminal
menus. Desktop agents have no PTY, but their existing conversations accept phone
messages through the app's own interface:

- **ChatGPT app** uses `codex queue --thread <id> --message <text>`. The desktop
  app polls that persistent queue and runs the prompt in the same conversation,
  with its normal `UserPromptSubmit` and `Stop` hooks. Perch finds the CLI either
  on `PATH` or inside `Codex.app`; set `PERCH_CODEX_BIN` to use another copy.
- **Antigravity IDE** only allows `agentapi send-message --as-user` inside a
  sidecar, so `perch antigravity install` registers a small Perch sidecar under
  `~/.gemini/config/sidecars/perch/`. Restart Antigravity after installing so it
  launches the sidecar. Remove it with `perch antigravity uninstall`.

A queued message is reported **Delivered** when the app's queue accepts it;
consumption may follow a few seconds later (Codex polls about every ten
seconds), and the turn then appears on the phone as usual. Sessions the adapter
cannot reach stay read-only and show a notice instead of a composer.

Codex requires you to trust the hook commands the first time: in Codex CLI via
its `/hooks` view, in the ChatGPT app via app settings. Older builds also need
`codex_hooks = true` under `[features]` in `~/.codex/config.toml`. Remove
user-level hooks with `perch codex uninstall` or `perch antigravity uninstall`.

`perch update` refreshes hooks only for agents that already had them installed,
and installs the Antigravity sidecar once for users who already had Antigravity
hooks. Restart Antigravity after that so it launches the sidecar. If an update
adds a new hook event, the ChatGPT app asks you to trust the hooks again. A hook or
sidecar you deliberately disabled is left disabled.

Updates also stream checkpoints — downloading, installing, restarting, ready —
so the phone's update card can show a progress bar. Checkpoints are transient
and never enter the transcript; relay-mode phones need relay 0.4.6 (protocol 6) or later,
while direct-paired phones get them immediately.

Composer predictions are off by default. When enabled on the phone, Perch can
show one suggested next message after a genuine completed ChatGPT app turn as
a muted draft in the empty composer. There are two explicit choices:

- **Native** asks the ChatGPT app's app-server for its own suggestion. It may
  generate new text and use Codex usage. It needs the ChatGPT app's app-server control
  socket and a Codex build that implements `thread/prediction/request`; the
  probe reports Native as unavailable otherwise (for example, codex-cli
  0.171.0-alpha.13.2 answers `-32601`).
- **Independent** makes one additional non-agentic chat-completions request to
  an endpoint you configure. It sends only the recent visible user and final
  assistant messages for that chat (at most 12 messages / 12,000 characters),
  with tools disabled, no retries and no streaming. It may use quota or cost
  money and may word things differently from the ChatGPT app. ChatGPT app credentials
  are never read or reused. Configure it on the computer that runs the watcher
  and restart it:

  ```sh
  export PERCH_INDEPENDENT_BASE_URL="https://your-endpoint.example/v1"   # OpenAI-compatible
  export PERCH_INDEPENDENT_MODEL="your-model"
  export PERCH_INDEPENDENT_API_KEY="..."   # omit for a local endpoint that needs none
  perch restart
  ```

  Setting these variables is the explicit authorization to send that bounded
  context to that endpoint. Independent is never enabled automatically when
  Native fails; the phone selection stays exactly what you chose.

Suggestions are transient encrypted controls, never transcript rows or pushes,
and are never sent until you edit and tap Send. The current release is relay
0.4.9 (protocol 9) and client 0.5.19 (protocol 11); direct pairing needs the new
client only. See `docs/cli-draft-transfer.md` for one-time **Continue on laptop**
draft transfer.

The relay and the phone side are agent-agnostic; adding another agent means
adding a client adapter, not changing the relay.

## Start from the phone

The phone can start a CLI agent (`claude`, `codex`, or `agy`) on this computer.
Desktop apps are never started remotely. Configure a folder first:

```sh
perch config start on                 # allow starts from the paired phone
perch config root ~/code              # default folder for every agent
perch config root --agent codex ~/work
perch config show                     # what the phone sees
```

Starting a session creates `<root>/<name>` when the folder does not exist and
runs the agent there. Perch also pre-trusts that folder with the agent: Claude's
trust dialog must succeed or the start fails; Codex and Antigravity trust
problems are reported as warnings. Everything stays inside the configured roots:
names may not contain `/`, may not start with `~` or `-`, and symlink escapes
are rejected. The phone can read and edit the same roots from
**Settings → Computers → Remote Start**; edits are sent encrypted, never
through relay metadata. The command line remains the source of truth and
`perch config show` reflects phone changes.

A phone-started session stays connected while you are home, so the phone can
type into it without pressing `perch away`, and it can be ended from
**Chat Details → End Session**.

## Sessions in tmux

A session started from the phone runs `perch <agent>` in a window of a tmux
session named `perch` on the default tmux server. Laptop-started sessions are
unchanged: they stay in whatever terminal or tmux session you launched them in.

```sh
tmux attach -t perch
```

Each window is named after the session. Window names may contain dots and may
repeat, so prefer the exact target `perch status` prints
(`session:window.pane`) over `perch:<name>`:

```sh
perch status                        # each session carries a target like perch:0.1
tmux select-window -t perch:0.1
```

Moving a pane is safe: the launcher and the phone connection follow the
process, not its position. The same target is the source of a move.

```sh
tmux move-pane -s perch:0.1 -t <your-session>:<window>
tmux join-pane -s perch:0.1 -t <your-session>
tmux break-pane -s perch:0.1
```

Closing the pane ends the session, like **Chat Details → End Session** on the
phone. `perch status` adds the `tmux` target to each session whose launcher
pane it can find.

The session name and server socket can be changed in `~/.perch/tmux.json`. The
usual file is just `{"session": "perch"}`; add `"socket": "perch"` as an
optional key to move off the default tmux server, then pass `-L perch` to every
tmux command. `PERCH_TMUX_SESSION` and `PERCH_TMUX_SOCKET` in the watcher's
environment override the file; restart the watcher (`perch restart`) after
changing either. A configured session name loses `:` and `.` (replaced with
`_`), because both break tmux target parsing.

tmux is optional. Without it, or if a window cannot be created, a phone start
falls back to a detached launcher and the watcher logs the reason to
`~/.perch/watcher.log`; everything except tmux visibility works the same. That
launcher's output goes to `~/.perch/logs/start-<ref>.log`: `<ref>` is the start
request's session name with unsafe characters replaced by `_`.

## Client

Install on every computer that runs a supported agent.

### One-command setup

```sh
curl -fsSL https://raw.githubusercontent.com/chalone0808/perch/main/setup.sh | bash
```

It reuses an existing Bun from `PATH` or `~/.bun` and only installs Bun when
none is found. It clones the repository to `~/.perch/app`, installs a `perch`
command under `<prefix>/bin`, and adds the PATH lines to your shell rc (printed
at the end; open a new shell or source it).

Then pair from the phone: **Settings → Add a Laptop** shows the exact
`perch pair …` command (single use, 10 minutes). For an unattended install that
pairs immediately, add `--server URL --code CODE` after `bash -s --`.

Options: `--prefix`, `--source PATH`, `--repo URL`, `--branch BRANCH`.

### Manual setup

```sh
git clone <repository-url> ~/.perch/app
alias perch='bun "$HOME/.perch/app/perch.ts"'   # add to ~/.zshrc or ~/.bashrc
```

Pair with a code from the phone (**Settings → Add a Laptop**):

```sh
perch pair https://api.example.com <code>
```

This writes `~/.perch/config.json` and reloads a running watcher. Then start
your agent through Perch:

```sh
perch claude [your usual claude flags]
perch codex [your usual codex args]
perch agy [your usual agy args]
```

`perch claude` writes `~/.perch/hooks.json` and launches Claude with it; it
does not modify your global Claude settings. `perch codex` and `perch agy` merge
Perch's entries into those agents' own hook configs and launch them in the PTY.
The phone can then follow the
session and answer permission prompts. Interactive terminal menus such as
`/rewind` can be driven from the phone's terminal sheet: the launcher serves a
read-only view of that terminal on its private key socket and accepts only the
named navigation keys the sheet sends. While the sheet holds a session, queued
phone messages wait. Closing always releases the session: the watcher presses a
single Esc only when its screen read shows a dialog (a menu hint like "Esc to
cancel" at the bottom), then delivers queued messages. It never presses Esc
twice, because Esc at an empty prompt reopens `/rewind`.

### Client commands

```sh
perch claude [args]                  # launch Claude Code with phone hooks
perch codex [args|install|uninstall] # launch Codex CLI, or install/remove user hooks (also the ChatGPT app)
perch agy [args|install|uninstall]   # launch Antigravity CLI, or install/remove its hooks
perch antigravity install|uninstall  # install/remove Antigravity IDE hooks and the Perch sidecar
perch status                         # relay, key, direct, watcher state
perch version                        # client and relay versions
perch pair <server> <code>           # connect or move this laptop; reloads a running watcher
perch unpair                         # remove this laptop from the relay; local history & direct mode stay
perch direct pair                    # print QR + one-time code to pair a phone directly (no relay)
perch direct devices                 # list locally paired phones
perch direct revoke <name|fp>        # revoke a locally paired phone immediately
perch direct on|off|status           # enable/disable/inspect direct LAN/Tailscale serving
perch away|home                      # pause or resume phone notifications
perch config show                    # remote-start settings the phone sees
perch config start on|off            # allow or block starts from the phone
perch config root [--agent <a>] <dir> # default or per-agent session folder
perch restart                        # reload the watcher
perch update                         # git pull this client checkout and reload
perch channel [stable|beta]          # show or switch this checkout's release channel
perch send <session> <text>          # inject a phone message locally
```

Unpair on the phone (**Settings → Computers**, swipe left) or with
`perch unpair` here. Both revoke this computer's relay token; its keys and local
history stay on the computer, and it can be paired again with a new code. The
phone can only unpair a computer, never another phone.

Config and state live in `~/.perch` (`config.json`, `local.json`, `tmux.json`, keys, hooks,
logs, socket, `perch.db`). Do not edit `config.json` by hand; re-pairing rewrites it.

## Local Direct Mode (No Relay)

You can pair an iPhone directly with this computer over LAN or Tailscale without
running a relay or creating an account:

```sh
perch direct pair
```

This ensures the watcher is running, enables local serving (`~/.perch/local.json`,
mode `0600`), advertises `_perch._tcp` via Bonjour (`dns-sd` / `avahi-publish-service`),
and prints a terminal QR code, a one-time pairing code (`XXXXX-XXXXXXXX`), the
computer's key fingerprint, and its reachable addresses.

In the iOS app's Setup screen, tap **Connect to a computer directly** and scan the
QR code, pick the computer from the Nearby list, or enter the address and code
manually.

- **Security**: Pairing codes expire after 10 minutes, are single-use, and lock out
  after 5 failed attempts. The 5-character prefix is a checksum of the computer's
  public key, verified by the phone before pairing. Pairing requests and responses
  are AES-256-GCM sealed and HMAC-authenticated with the X25519 direct key; only
  private LAN/loopback/Tailscale peers are accepted. Revoke a lost phone with
  `perch direct revoke <name|fingerprint>` (takes effect immediately on the next
  request or wakes any active long-poll with HTTP 401).
- **No background push**: Without a relay there is no APNs gateway. Sync, approvals,
  and terminal menus work whenever the app is open; notifications arrive when the
  app foregrounds.
- **Outbox retention**: Plaintext outbox rows in `~/.perch/perch.db` are pruned as
  soon as every paired phone (and the relay, in hybrid mode) has acknowledged past
  their sequence number, with a 7-day TTL backstop for offline phones. A newly paired
  phone starts at its pairing baseline plus a live snapshot and never replays older
  history.
- **Hybrid mode**: Local direct mode and relay pairing can coexist. `perch unpair`
  removes only the relay pairing (`config.json`) and keeps local direct serving active
  when enabled or locally paired phones exist.

## Sync compression

Direct sync and relay uploads negotiate HTTP gzip independently. Successful responses are gzipped
when `Accept-Encoding` allows it; the direct response proof still covers the uncompressed UTF-8
JSON, which the phone verifies after URLSession decodes it. A phone learns direct upload support
from `upload_gzip_v1` in a signed identity response and then sends gzip to
`POST /v1/direct/sync/gzip`; the original route stays identity-only, so an older watcher's 404
falls back safely. Relay support is learned from `X-Perch-Sync-Upload: gzip-v1`. Details:
`docs/sync-compression.md` in the parent repository.

## Channels

`main` is the stable channel; `beta` carries preview changes. Each computer
follows the branch of its own checkout, and its update check uses that branch.

```sh
perch channel                 # print this checkout's channel, branch, and commit
perch channel beta            # switch to beta and reload the watcher
perch channel stable          # switch back to main
```

A fresh install clones `main`. Pass `--branch beta` to `setup.sh` (or set
`PERCH_BRANCH=beta`) to install beta directly. Rerunning the installer without
`--branch` keeps an existing checkout on its current branch; pass `--branch`
to move it. Agents started before a switch keep running the old code until
restarted. A beta checkout made by an older installer can later fail to update
with "Not possible to fast-forward"; re-clone it or run `git fetch --unshallow`
there once.

## Updating

`perch update` pulls this client checkout and reloads the watcher. The relay is
a separate install with its own repository; update it by rerunning the relay's
`setup.sh` on the server (or `git pull` and restart `perch-relay` for a manual
checkout). Updating one does not update the other.

## Login service

The installer and every `perch update` register a per-user login service that starts the watcher
at login. Sessions stay in sync without waiting for the first agent to run, and sessions that
died with a reboot are marked ended:

- macOS: `~/Library/LaunchAgents/app.perch.watcher.plist` (LaunchAgent `app.perch.watcher`)
- Linux: `~/.config/systemd/user/perch.service` (systemd user unit `perch`)

```sh
perch service status     # installed / active / managed, and the service file
perch service install    # install or refresh it, and hand a running watcher over to it
perch service uninstall  # remove it and opt out of reinstalling
```

`perch update` installs or refreshes the service automatically, so the pulled checkout is what
starts next login. `perch service uninstall` is a sticky opt-out: it writes
`<perch-home>/service-disabled` (usually `~/.perch/service-disabled`), and later updates and
`perch restart` leave the service off until `perch service install`, which clears the marker.

On a headless Linux host, enable linger once so the user unit starts at boot instead of at
login:

```sh
loginctl enable-linger "$USER"
```

Run `perch service uninstall` before deleting the checkout; otherwise the service keeps trying
to start a watcher from a path that no longer exists.

## Versions

The client reports its `version` and wire `protocol` at startup:

```sh
perch version
```

That prints the running watcher's version and, when paired, the relay's
`GET /v1/version` response. The phone also sees each computer's version through
the normal relay sync and warns when a computer's protocol is too old for the
app.

## Security

- `~/.perch` holds the pairing keys and config; keep it private.
- Revoke a lost computer from the phone, or from the relay with `revoke`.
- The relay never sees message bodies; it stores sealed envelopes and routing
  metadata only.
- The terminal screen view and key endpoint live on the same 0600 per-session
  socket as the agent launcher's keystrokes; only your user can read or use them.

## Tests

```sh
bun test test/
```

## License

BSD 3-Clause. See `LICENSE`.
