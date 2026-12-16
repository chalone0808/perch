# Contributing

## Commit messages

Prefix every commit with the narrowest owning tag and an imperative subject:

- `[Hooks]` — hook entry, permission and approval plumbing
- `[Adapters]` — agent adapters (Claude, Codex, agy/Antigravity)
- `[Watcher]` — watcher session lifecycle, delivery, sync
- `[PTY]` — launcher, keys socket, terminal screen bridge
- `[Sync]` — relay/direct transport and wire protocol
- `[CLI]` — `perch` commands (pair, setup, config, status, update)
- `[Install]` — installers, setup scripts, updates
- `[Tests]` — test harness and fixtures only
- `[Laptop]` — client-wide changes that span the above
- `[Docs]`, `[Build]`, `[Meta]` — documentation, build/release, process

Commit tags only — do not create Git tags per commit.
