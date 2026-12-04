// The client's release version and wire protocol.
//
// Bump VERSION for every release. Bump PROTOCOL only when a phone built for the previous
// protocol can no longer talk to this client; the app treats a lower protocol as "update perch".
// 0.5.11 gates the phone-prompt echo on the phone's advertised `phone_echo` capability, so the
// frozen Flutter app no longer shows a duplicate of a prompt typed on the phone.
export const VERSION = '0.5.11'
// 7 added check-only update requests: `update` with `{ check: true }` looks for a newer client
// without pulling, so the phone can offer an in-chat update card safely.
export const PROTOCOL = 7
