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
export const VERSION = '0.5.19'
// 7 added check-only update requests: `update` with `{ check: true }` looks for a newer client
// without pulling, so the phone can offer an in-chat update card safely.
// 8 adds remote session start/end and encrypted start-config exchange.
// 9 adds encrypted composer prediction requests and replies (native provider).
// 10 adds `draft_write`/`draft_result`: one-time phone→CLI draft transfer with a launcher-issued,
// single-use token. Live sync, previews and suggestions remain a later protocol.
// 11 adds `set_auto_approve`/`auto_approve_result` and the `auto_approve` field on
// `session_start`, so the phone only offers per-chat automation to a laptop that enforces it.
export const PROTOCOL = 11
