// The client's release version and wire protocol.
//
// Bump VERSION for every release. Bump PROTOCOL only when a phone built for the previous
// protocol can no longer talk to this client; the app treats a lower protocol as "update perch".
// 0.5.11 gates the phone-prompt echo on the phone's advertised `phone_echo` capability, so the
// frozen Flutter app no longer shows a duplicate of a prompt typed on the phone.
// 0.5.13 adds desktop prompt delivery: Codex conversations accept `codex queue`, and the
// Antigravity IDE accepts prompts through a Perch sidecar using `agentapi --as-user`.
// 0.5.14 refreshes installed hooks after an update and streams update checkpoints for the phone's
// progress bar (CLI and phone-driven updates).
// 0.5.15 serializes desktop delivery, persists echo correlation across restarts, reports the
// two-stage accepted/consumed delivery state, gates progress on relay protocol 6, and checks the
// Antigravity sidecar's runtime health before advertising prompts.
// 0.5.16 adds opt-in native Codex composer predictions over encrypted prediction controls.
// 0.5.17 adds the opt-in Independent provider (bounded visible context to a configured endpoint).
// 0.5.18 adds one-time Continue on laptop draft transfer for attached Claude Code and Codex CLI
// sessions. The draft is pasted once into an empty composer and never submitted.
// 0.5.19 adds per-chat approval automation (`off`/`safe`/`all`), enforced while Away.
// 0.5.21 adds the per-chat manual-approval owner for desktop apps: the app's own prompt stays
// in charge by default, and a chat can opt into phone gating while Away.
// 0.5.22 anchors desktop sessions on the app's own process and ignores the app's idle
// SessionEnd, so evicting an idle thread no longer marks the chat ended on the phone.
// 0.5.23 publishes per-session model/effort/context usage on `session_context`, refreshed from
// each agent's own transcript or rollout after every response.
// 0.5.24 ties each desktop approval to one paired phone and fixes context delivery.
// 0.5.26 holds queued prompts while the CLI composer still shows text (a running /compact kept
// its text, and a message typed behind it became /compactHi), serializes per-session input,
// delivers each queued phone message as its own prompt, and lets the next message replace a
// prompt Esc returned to the composer on an exact match.
// 0.5.27 adds release channels: `perch channel` shows or switches this checkout between the
// stable (main) and beta branches, update checks and `/version` follow the checkout's branch,
// and the installer keeps an existing checkout on its current branch.
export const VERSION = '0.5.27'
// 7 added check-only update requests: `update` with `{ check: true }` looks for a newer client
// without pulling, so the phone can offer an in-chat update card safely.
// 8 adds remote session start/end and encrypted start-config exchange.
// 9 adds encrypted composer prediction requests and replies (native provider).
// 10 adds `draft_write`/`draft_result`: one-time phone→CLI draft transfer with a launcher-issued,
// single-use token. Live sync, previews and suggestions remain a later protocol.
// 11 adds `set_auto_approve`/`auto_approve_result` and the `auto_approve` field on
// `session_start`, so the phone only offers per-chat automation to a laptop that enforces it.
// 12 adds `manual_approvals_supported`/`manual_approvals` to `session_start` and a `manual`
// field on the existing approval control, so the phone can choose who answers desktop apps.
// 13 adds `session_context` and the `context` snapshot field, so a phone only shows usage from a
// laptop that refreshes it after every response.
// 14 scopes manual approvals to the requesting phone. Other phones see 'other'.
export const PROTOCOL = 14
