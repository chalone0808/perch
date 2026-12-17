#!/usr/bin/env bun
// Repeatable, content-free size benchmark for the HTTP sync bodies. It uses temporary device
// keys and seeded synthetic text, then prints only scenario names and byte counts. Decoded
// messages are compared field by field so a size win can never hide a correctness change.
//
//   bun bench/sync-compression.ts
//
// The encryption nonces are random, so exact byte counts move a little between runs; ratios and
// the round-trip checks are stable.
import { generateKeyPairSync } from 'node:crypto'
import { Keys, type Version } from '../src/e2e'
import { gzipBytes, gzipSavesEnough, ungzipSingleMember } from '../src/compression'

const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
const phone = mk()
const mac = mk()
const mac2 = mk()
const mac3 = mk()

// A small deterministic PRNG so the "random Base64" fixture does not change shape per run.
const seeded = (() => {
  let state = 0x5eed1234
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state
  }
})()
const randomBase64 = (bytes: number) => {
  const out = new Uint8Array(bytes)
  for (let i = 0; i < bytes; i++) out[i] = seeded() & 0xff
  return Buffer.from(out).toString('base64')
}

const fixtures: { name: string; text: string }[] = [
  { name: 'one-line prompt', text: 'Continue.' },
  { name: 'short English', text: 'Please summarize the last test failures and suggest a fix.' },
  { name: 'short Chinese', text: '请总结最近的测试失败，并给出修复建议。' },
  { name: 'short paragraph', text: 'The watcher syncs with the relay every few seconds while idle. A prompt from the phone is sealed once per machine and written to the outbox.'.repeat(2) },
  { name: 'English prose', text: 'Perch forwards end-to-end encrypted messages between a phone and its paired laptop. The relay only sees routing metadata and an opaque envelope, so HTTP compression can shrink the wire representation without changing what either peer reads. '.repeat(4) },
  { name: 'longer prose', text: 'A longer agent reply includes several paragraphs of explanation, a numbered list, and enough repeated structure that a general-purpose compressor has something to work with. '.repeat(10) },
  { name: 'source code', text: Array.from({ length: 40 }, (_, i) => `export function handler${i}(request, context) {\n  const value = context?.value ?? ${i}\n  return { ok: value > 0, index: ${i}, items: [1, 2, 3].map((n) => n * value) }\n}`).join('\n') },
  { name: 'repetitive log', text: Array.from({ length: 80 }, (_, i) => `2026-12-17T12:00:${String(i % 60).padStart(2, '0')}Z work unit ${i} completed; retry=0 status=ok`).join('\n') },
  { name: 'terminal redraw', text: Array.from({ length: 60 }, (_, i) => `\x1b[2K\r${i % 2 ? '\\' : '|'} building target ${i}/60 ... ${(i * 7) % 100}%`).join('\n') },
  { name: 'large reply', text: 'Here is the detailed answer.\n\n' + 'The implementation uses a bounded reader, a strict decoder, and a signed capability exchange. '.repeat(60) },
  { name: 'random Base64', text: randomBase64(1024) },
]

const recipientsFor = (count: number) => [mac, mac2, mac3].slice(0, count)

const makeRequest = (version: Version, recipientCount: number, text: string | null) => {
  const outbox = text == null ? [] : recipientsFor(recipientCount).map((_, i) => {
    const message = { id: `req-${i}`, type: 'draft_write', session_id: 's1', body: { text } }
    return phone.sealMessage('down', message, recipientsFor(recipientCount).map((k) => k.pub), version)
  })
  return JSON.stringify({
    after: 12,
    protocol: 2,
    outbox,
    wait: 0,
    pubkey: phone.pub,
    e2e: version,
    phone_echo: 1,
  })
}

const makeResponse = (version: Version, count: number, text: string) => {
  const inbox = Array.from({ length: count }, (_, i) => {
    const message = { id: `rsp-${i}`, type: 'agent_reply', session_id: 's1', body: { text: `${text} #${i}` } }
    return mac.sealMessage('up', message, [phone.pub], version)
  })
  return JSON.stringify({
    acked: inbox.map((m) => (m as any).id),
    inbox,
    cursor: count,
    relay_protocol: 7,
    device_id: 'dev_phone',
    cursor_token: 'relay:dev_phone:' + count,
    machines: [{ name: 'mac', pubkey: mac.pub, e2e: version, device_id: 'dev_mac', protocol: 8, version: '0.5.0' }],
  })
}

const verifyRequest = (raw: string) => {
  const body = JSON.parse(raw)
  for (const sealed of body.outbox ?? []) {
    let opened = false
    for (const recipient of recipientsFor(3)) {
      if (recipient.openMessage('down', sealed, [phone.pub])) {
        opened = true
        break
      }
    }
    if (!opened) throw new Error('a request message did not open for any recipient')
  }
}

const verifyResponse = (raw: string, expected: string[]) => {
  const body = JSON.parse(raw)
  const texts: string[] = []
  for (const sealed of body.inbox ?? []) {
    const opened = phone.openMessage('up', sealed, [mac.pub])
    if (!opened) throw new Error('a response message did not open')
    texts.push((opened.body as any).text)
  }
  if (texts.join('\n') !== expected.join('\n')) throw new Error('decoded response text changed')
}

const row = (name: string, raw: string, verify: () => void) => {
  verify()
  const identity = Buffer.byteLength(raw)
  const gzip = gzipBytes(Buffer.from(raw))
  return gzip.then((compressed) => {
    if (Buffer.from(ungzipSingleMember(compressed, 8 * 1024 * 1024)).toString('utf8') !== raw) {
      throw new Error(`${name}: gzip round trip changed bytes`)
    }
    const ratio = ((identity - compressed.length) / identity) * 100
    return {
      name,
      identity,
      gzip: compressed.length,
      ratio,
      eligible: gzipSavesEnough(identity, compressed.length),
    }
  })
}

const rows: { name: string; identity: number; gzip: number; ratio: number; eligible: boolean }[] = []

const add = async (name: string, raw: string, verify: () => void) => {
  rows.push(await row(name, raw, verify))
}

for (const version of [1, 2] as Version[]) {
  for (const count of [1, 3]) {
    for (const fixture of fixtures) {
      const raw = makeRequest(version, count, fixture.text)
      await add(`request e2e${version} x${count} ${fixture.name}`, raw, () => verifyRequest(raw))
    }
  }
  const idle = makeRequest(version, 1, null)
  await add(`request e2e${version} idle poll`, idle, () => verifyRequest(idle))

  const one = makeResponse(version, 1, 'The last test run passed. Here are the details.')
  await add(`response e2e${version} one reply`, one, () => verifyResponse(one, ['The last test run passed. Here are the details. #0']))

  const catchUpText = 'Catch-up reply from the laptop after the phone was away for a while.'
  const catchUp = makeResponse(version, 100, catchUpText)
  await add(`response e2e${version} 100-message catch-up`, catchUp, () =>
    verifyResponse(catchUp, Array.from({ length: 100 }, (_, i) => `${catchUpText} #${i}`)))
}

const width = Math.max(...rows.map((r) => r.name.length))
console.log('scenario'.padEnd(width) + '  identity   gzip   saved   use?')
for (const r of rows) {
  console.log(
    r.name.padEnd(width) + '  ' +
    String(r.identity).padStart(8) + '  ' +
    String(r.gzip).padStart(5) + '  ' +
    `${r.ratio.toFixed(1)}%`.padStart(6) + '  ' +
    (r.eligible ? 'yes' : 'identity'),
  )
}
console.log('\nAll fixture bodies decoded to identical messages.')
