// The client's release version and wire protocol.
//
// Bump VERSION for every release. Bump PROTOCOL only when a phone built for the previous
// protocol can no longer talk to this client; the app treats a lower protocol as "update perch".
export const VERSION = '0.5.10'
// 7 added check-only update requests: `update` with `{ check: true }` looks for a newer client
// without pulling, so the phone can offer an in-chat update card safely.
export const PROTOCOL = 7
