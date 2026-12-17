import { test, expect } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Watcher, DirectService, directHandler, isPrivatePeer, serve,
  type Msg,
} from '../src/watcher'
import {
  Keys, directRequestProof, directResponseProof, sameProof,
  directSeal, directOpen, pairCodeChecksum, normalizePairCode, generatePairCode,
  fingerprint,
} from '../src/e2e'
import { VERSION, PROTOCOL } from '../src/version'

const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
const msg = (type: string, body: any, session_id = 's1', id = crypto.randomUUID()): Msg => ({ id, type, session_id, body, ts: '' })

function signedReq(
  path: string,
  body: any,
  phone: Keys,
  machine: Keys,
  opts: { ts?: string; nonce?: string; key?: Buffer; phonePub?: string; nowMs?: number } = {},
) {
  const raw = JSON.stringify(body)
  const ts = opts.ts ?? String(Math.floor((opts.nowMs ?? Date.now()) / 1000))
  const nonce = opts.nonce ?? crypto.randomUUID()
  const key = opts.key ?? phone.directKey(machine.pub)
  return {
    nonce,
    key,
    req: new Request(`http://laptop${path}`, {
      method: 'POST',
      headers: {
        'x-perch-phone': opts.phonePub ?? phone.pub,
        'x-perch-ts': ts,
        'x-perch-nonce': nonce,
        'x-perch-auth': directRequestProof(key, 'POST', path, ts, nonce, raw),
      },
      body: raw,
    }),
  }
}

function pairReq(
  inner: any,
  phone: Keys,
  machine: Keys,
  opts: { ts?: string; nonce?: string; key?: Buffer; aad?: string; nowMs?: number } = {},
) {
  const nonce = opts.nonce ?? crypto.randomUUID()
  const key = opts.key ?? phone.directKey(machine.pub)
  const sealed = directSeal(key, JSON.stringify(inner), opts.aad ?? `direct-pair-req-v1\n${nonce}`)
  return signedReq('/v1/direct/pair', { sealed }, phone, machine, { ...opts, nonce, key })
}

test('cross-language vectors: Crockford checksum, normalizePairCode, directSeal/directOpen', () => {
  // Deterministic 32-byte public key (0x00..0x1f) for cross-language Swift verification
  const seqPub = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64url')
  const zeroPub = Buffer.alloc(32, 0).toString('base64url')
  const seqCheck = pairCodeChecksum(seqPub)
  const zeroCheck = pairCodeChecksum(zeroPub)
  expect(seqCheck).toHaveLength(5)
  expect(zeroCheck).toHaveLength(5)
  expect(seqCheck).toBe('S20RQ')
  expect(zeroCheck).toBe('9TG6H')

  // Normalization: whitespace, hyphens, case, Crockford ambiguous chars I/L -> 1, O -> 0
  expect(normalizePairCode('e43c8 - abcd efgh')).toBe('E43C8-ABCDEFGH')
  expect(normalizePairCode('iLo01-12345678')).toBe('11001-12345678')
  expect(normalizePairCode('E43C8-ABCDEFG')).toBeNull() // too short
  expect(normalizePairCode('E43C8-ABCDEFGU')).toBeNull() // 'U' not in Crockford

  const code = generatePairCode(seqPub)
  expect(code.startsWith(`${seqCheck}-`)).toBe(true)
  expect(normalizePairCode(code)).toBe(code)

  // directSeal / directOpen round-trip + tamper rejection
  const key = Buffer.alloc(32, 0x42)
  const sealed = directSeal(key, '{"hello":"world"}', 'direct-pair-req-v1\nnonce1')
  expect(directOpen(key, sealed, 'direct-pair-req-v1\nnonce1')).toBe('{"hello":"world"}')
  expect(directOpen(key, sealed, 'direct-pair-req-v1\nnonce2')).toBeNull() // wrong AAD
  expect(directOpen(key, sealed)).toBeNull() // missing AAD
  expect(directOpen(Buffer.alloc(32, 0x43), sealed, 'direct-pair-req-v1\nnonce1')).toBeNull() // wrong key
  // Flip one char in ciphertext
  const flipped = sealed.slice(0, -1) + (sealed.endsWith('A') ? 'B' : 'A')
  expect(directOpen(key, flipped, 'direct-pair-req-v1\nnonce1')).toBeNull()
  expect(directOpen(key, 'short')).toBeNull()

  // Without AAD
  const noAad = directSeal(key, 'plain')
  expect(directOpen(key, noAad)).toBe('plain')
  expect(directOpen(key, noAad, 'extra')).toBeNull()
})

test('isPrivatePeer handles IPv4, IPv4-mapped IPv6, ULA, link-local with zone, and rejects public IPs', () => {
  expect(isPrivatePeer('127.0.0.1')).toBe(true)
  expect(isPrivatePeer('::1')).toBe(true)
  expect(isPrivatePeer('10.0.0.5')).toBe(true)
  expect(isPrivatePeer('192.168.1.9')).toBe(true)
  expect(isPrivatePeer('172.16.0.1')).toBe(true)
  expect(isPrivatePeer('172.31.255.254')).toBe(true)
  expect(isPrivatePeer('100.64.0.1')).toBe(true)
  expect(isPrivatePeer('100.127.255.254')).toBe(true)
  expect(isPrivatePeer('::ffff:192.168.1.9')).toBe(true)
  expect(isPrivatePeer('fd12:3456:789a::1')).toBe(true)
  expect(isPrivatePeer('fc00::1')).toBe(true)
  expect(isPrivatePeer('fe80::1%en0')).toBe(true)
  expect(isPrivatePeer('febf::abcd%utun3')).toBe(true)

  expect(isPrivatePeer('8.8.8.8')).toBe(false)
  expect(isPrivatePeer('172.32.0.1')).toBe(false)
  expect(isPrivatePeer('100.128.0.1')).toBe(false)
  expect(isPrivatePeer('2001:db8::1')).toBe(false)
  expect(isPrivatePeer('2606:4700:4700::1111')).toBe(false)
})

test('pairing success, baseline + snapshot ordering, version/info/unpair, and replay rejection', async () => {
  const machine = mk(), phone = mk()
  let clock = 1_700_000_000_000
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-local-')), hasRelayConfig: false })
  w.machine = 'studio-mac'
  w.clientUpdate = { available: true, latest: 'deadbeef', checked: clock }
  // Start a session before pairing; because no phones exist yet, emit() skips outbox,
  // but session is stored in `sessions` so snapshotTo() will emit it on pairing.
  w.sessionStart({ session_id: 's1', cwd: '/repo', keys: '/tmp/k.sock' })
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(0)

  const handle = directHandler(w, { machine: 'studio-mac', keys: machine, now: () => clock })

  // GET /v1/version
  const verRes = await handle(new Request('http://laptop/v1/version'), '192.168.1.2')
  expect(verRes.status).toBe(200)
  expect(await verRes.json()).toEqual({
    id: w.directId,
    version: VERSION,
    protocol: PROTOCOL,
    latest_client_version: 'deadbeef',
  })

  // GET /v1/direct/info before code
  const infoBefore = await (await handle(new Request('http://laptop/v1/direct/info'), '192.168.1.2')).json() as any
  expect(infoBefore).toMatchObject({
    name: 'studio-mac',
    device_id: w.directId,
    direct_id: w.directId,
    pubkey: machine.pub,
    protocol: PROTOCOL,
    version: VERSION,
    e2e: 2,
    pairing: false,
    fingerprint: fingerprint(machine.pub),
  })

  // Public peer rejected on info/version
  expect((await handle(new Request('http://laptop/v1/direct/info'), '8.8.8.8')).status).toBe(403)
  expect((await handle(new Request('http://laptop/v1/version'), '8.8.8.8')).status).toBe(403)

  // Seed a pre-existing outbox row so baseline > 0
  w.db.run('insert into outbox (id, json, relay_acked, created) values (?, ?, 0, ?)', ['old-1', JSON.stringify(msg('agent_reply', { text: 'old' })), clock])
  const preHead = (w.db.query('select max(seq) h from outbox').get() as { h: number }).h

  // Mint code
  const { code } = w.createPairCode(machine.pub, 10 * 60_000, clock)
  const infoActive = await (await handle(new Request('http://laptop/v1/direct/info'), '192.168.1.2')).json() as any
  expect(infoActive.pairing).toBe(true)

  // Pair
  const { req, nonce, key } = pairReq({ code, name: 'iPhone 16', e2e: 2, phone_echo: 1 }, phone, machine, { nowMs: clock })
  const res = await handle(req, '192.168.1.2')
  expect(res.status).toBe(200)
  const text = await res.text()
  expect(sameProof(res.headers.get('x-perch-auth')!, directResponseProof(key, nonce, text))).toBe(true)
  const { sealed } = JSON.parse(text)
  const opened = JSON.parse(directOpen(key, sealed, `direct-pair-res-v1\n${nonce}`)!)
  expect(opened.ok).toBe(true)
  expect(typeof opened.token).toBe('string')
  expect(opened.head).toBe(preHead)
  expect(opened.machine).toMatchObject({
    name: 'studio-mac',
    device_id: w.directId,
    direct_id: w.directId,
    pubkey: machine.pub,
    protocol: PROTOCOL,
    version: VERSION,
    e2e: 2,
  })

  // Code is now consumed: info.pairing is false and replay fails
  const infoAfter = await (await handle(new Request('http://laptop/v1/direct/info'), '192.168.1.2')).json() as any
  expect(infoAfter.pairing).toBe(false)
  const replay = pairReq({ code, name: 'iPhone 16' }, phone, machine, { nowMs: clock })
  expect((await handle(replay.req, '192.168.1.2')).status).toBe(401)

  // First sync with after = 0 is clamped to baseline (preHead), so 'old-1' is NOT delivered,
  // while the post-pairing snapshot rows ARE delivered!
  const sync1 = signedReq('/v1/direct/sync', { after: 0, wait: 0 }, phone, machine, { nowMs: clock })
  const sync1Res = await handle(sync1.req, '192.168.1.2')
  expect(sync1Res.status).toBe(200)
  const sync1Body = await sync1Res.json() as any
  expect(sync1Body.machine).toMatchObject({ device_id: w.directId, direct_id: w.directId, name: 'studio-mac' })
  const types = sync1Body.inbox.map((m: any) => m.type)
  expect(types).toContain('session_start')
  expect(types).toContain('presence')
  expect(types).not.toContain('agent_reply')

  // Down message with directId works
  const downMsg = { ...msg('presence', { away: true }, null as any), machine_id: w.directId }
  const sync2 = signedReq('/v1/direct/sync', {
    after: sync1Body.cursor,
    outbox: [phone.sealMessage('down', downMsg, [machine.pub], 2)],
    wait: 0,
  }, phone, machine, { nowMs: clock })
  const sync2Body = await (await handle(sync2.req, '192.168.1.2')).json() as any
  expect(sync2Body.acked).toEqual([downMsg.id])
  expect(w.away).toBe(true)

  // POST /v1/unpair uses the same HMAC proof as sync: an unknown key is rejected, the paired
  // phone's signed request revokes it, and a later sync is unauthorized.
  const stranger = mk()
  const wrongUnpair = signedReq('/v1/unpair', {}, stranger, machine, { nowMs: clock })
  expect((await handle(wrongUnpair.req, '192.168.1.2')).status).toBe(401)

  const unpair = signedReq('/v1/unpair', {}, phone, machine, { nowMs: clock })
  expect((await handle(unpair.req, '192.168.1.2')).status).toBe(200)

  expect(w.localPhones()).toHaveLength(0)
  // Subsequent sync is unauthorized
  const sync3 = signedReq('/v1/direct/sync', { after: sync2Body.cursor, wait: 0 }, phone, machine, { nowMs: clock })
  expect((await handle(sync3.req, '192.168.1.2')).status).toBe(401)
})

test('expired code, wrong code, 5-failure lockout, concurrent single-use race, and tamper rejection', async () => {
  const machine = mk(), phone1 = mk(), phone2 = mk()
  let clock = 1_700_000_000_000
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-lock-')), hasRelayConfig: false })
  const handle = directHandler(w, { machine: 'mac', keys: machine, now: () => clock })

  // Expired code
  const { code: expCode } = w.createPairCode(machine.pub, 1000, clock)
  clock += 2000
  expect((await handle(pairReq({ code: expCode, name: 'p1' }, phone1, machine, { nowMs: clock }).req, '192.168.1.10')).status).toBe(401)

  // Tampered seal (wrong AAD)
  const { code: goodCode } = w.createPairCode(machine.pub, 600_000, clock)
  expect((await handle(pairReq({ code: goodCode, name: 'p1' }, phone1, machine, { aad: 'wrong-aad', nowMs: clock }).req, '192.168.1.11')).status).toBe(401)

  // 5-failure lockout burns the active code
  const badCode = `${pairCodeChecksum(machine.pub)}-00000000`
  for (let i = 0; i < 5; i++) {
    const r = pairReq({ code: badCode, name: 'attacker' }, phone1, machine, { nowMs: clock })
    expect((await handle(r.req, `192.168.1.${20 + i}`)).status).toBe(401)
  }
  // 6th attempt with the REAL code is now rejected because attempts reached 5
  expect((await handle(pairReq({ code: goodCode, name: 'p1' }, phone1, machine, { nowMs: clock }).req, '192.168.1.30')).status).toBe(401)

  // Concurrent single-use race: two phones try the same fresh code concurrently
  const { code: raceCode } = w.createPairCode(machine.pub, 600_000, clock)
  const r1 = pairReq({ code: raceCode, name: 'p1' }, phone1, machine, { nowMs: clock })
  const r2 = pairReq({ code: raceCode, name: 'p2' }, phone2, machine, { nowMs: clock })
  const [res1, res2] = await Promise.all([handle(r1.req, '192.168.1.40'), handle(r2.req, '192.168.1.41')])
  expect([res1.status, res2.status].sort()).toEqual([200, 401])
})

test('device persistence, stable directId, and phones() union with relay phones (local wins)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-persist-'))
  const dbPath = join(dir, 'perch.db')
  const phoneA = mk(), phoneB = mk()
  const w1 = new Watcher(dbPath, { home: dir, hasRelayConfig: false })
  const id1 = w1.directId
  expect(id1.startsWith('dev_local_')).toBe(true)

  w1.db.run(
    'insert into paired_phones (pubkey, name, e2e, phone_echo, token_hash, created, last_seen, baseline, revoked) values (?, ?, 2, 1, ?, ?, ?, 0, 0)',
    [phoneA.pub, 'Local Name', 'hashA', Date.now(), Date.now()],
  )
  w1.set('phones', JSON.stringify([
    { name: 'Relay Name A', pubkey: phoneA.pub, e2e: 1 },
    { name: 'Relay Phone B', pubkey: phoneB.pub, e2e: 2 },
  ]))
  w1.db.close()

  const w2 = new Watcher(dbPath, { home: dir, hasRelayConfig: false })
  expect(w2.directId).toBe(id1)
  const merged = w2.phones()!
  expect(merged).toHaveLength(2)
  expect(merged.find((p) => p.pubkey === phoneA.pub)).toMatchObject({ name: 'Local Name', e2e: 2 })
  expect(merged.find((p) => p.pubkey === phoneB.pub)).toMatchObject({ name: 'Relay Phone B', e2e: 2 })
  w2.db.close()
})

test('setActive emits turn in relay-less mode when local phones exist without changing relayProtocol', () => {
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-turn-')), hasRelayConfig: false })
  const phone = mk()
  // No local phones yet -> silent and outbox stays empty
  w.setActive('s1', true)
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(0)
  expect(w.relayProtocol).toBe(0)

  // Add local phone -> turn emits
  w.db.run(
    'insert into paired_phones (pubkey, name, e2e, phone_echo, token_hash, created, last_seen, baseline, revoked) values (?, ?, 2, 1, ?, ?, ?, 0, 0)',
    [phone.pub, 'iPhone', 'h', Date.now(), Date.now()],
  )
  w.setActive('s1', false)
  const rows = (w.db.query('select json from outbox').all() as { json: string }[]).map((r) => JSON.parse(r.json))
  expect(rows.some((m) => m.type === 'turn' && m.body.working === false)).toBe(true)
  expect(w.relayProtocol).toBe(0)
})

test('outbox pruning: one phone, two phones, hybrid relay_acked, local-only to, and 7-day TTL', async () => {
  const machine = mk(), p1 = mk(), p2 = mk(), relayPhone = mk()
  let clock = 1_700_000_000_000
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-prune-')), hasRelayConfig: false })
  const handle = directHandler(w, { machine: 'mac', keys: machine, now: () => clock })

  // Pair p1 and p2
  const c1 = w.createPairCode(machine.pub, 600_000, clock).code
  expect((await handle(pairReq({ code: c1, name: 'p1' }, p1, machine, { nowMs: clock }).req, '192.168.1.1')).status).toBe(200)
  const c2 = w.createPairCode(machine.pub, 600_000, clock).code
  expect((await handle(pairReq({ code: c2, name: 'p2' }, p2, machine, { nowMs: clock }).req, '192.168.1.2')).status).toBe(200)
  w.db.run('delete from outbox')

  // Emit one broadcast row and one p1-only row
  w.emit('agent_reply', 's1', { text: 'broadcast' })
  w.emit('agent_reply', 's1', { text: 'only-p1' }, false, [p1.pub])
  const [rB, rP1] = w.db.query('select seq from outbox order by seq').all() as { seq: number }[]

  // p1 acks past both -> p1-only row is pruned, broadcast row stays for p2
  await handle(signedReq('/v1/direct/sync', { after: rP1!.seq, wait: 0 }, p1, machine, { nowMs: clock }).req, '192.168.1.1')
  expect((w.db.query('select seq from outbox').all() as { seq: number }[]).map((r) => r.seq)).toEqual([rB!.seq])

  // p2 acks past broadcast -> broadcast row is pruned
  await handle(signedReq('/v1/direct/sync', { after: rB!.seq, wait: 0 }, p2, machine, { nowMs: clock }).req, '192.168.1.2')
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(0)

  // Hybrid mode: relay_acked + local-only `to` row
  w.hasRelayConfig = true
  w.set('phones', JSON.stringify([{ name: 'relay', pubkey: relayPhone.pub }]))
  w.emit('agent_reply', 's1', { text: 'hybrid-broadcast' })
  w.emit('agent_reply', 's1', { text: 'local-only-target' }, false, [p1.pub])
  const [rH, rL] = w.db.query('select seq, id from outbox order by seq').all() as { seq: number; id: string }[]

  // Both local phones ack past both rows:
  // - local-only target row (rL) is pruned even though relay_acked = 0!
  // - hybrid broadcast row (rH) stays because relay_acked = 0!
  await handle(signedReq('/v1/direct/sync', { after: rL!.seq, wait: 0 }, p1, machine, { nowMs: clock }).req, '192.168.1.1')
  await handle(signedReq('/v1/direct/sync', { after: rL!.seq, wait: 0 }, p2, machine, { nowMs: clock }).req, '192.168.1.2')
  expect((w.db.query('select seq from outbox').all() as { seq: number }[]).map((r) => r.seq)).toEqual([rH!.seq])

  // Relay acks rH -> now pruned!
  w.db.run('update outbox set relay_acked = 1 where id = ?', [rH!.id])
  w.pruneOutbox(clock)
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(0)

  // 7-day TTL prunes unacked rows
  w.emit('agent_reply', 's1', { text: 'stale' })
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(1)
  w.pruneOutbox(Date.now() + 7 * 86_400_000 + 1000)
  expect((w.db.query('select count(*) n from outbox').get() as { n: number }).n).toBe(0)
})

test('revocation wakes a held long-poll and returns 401', async () => {
  const machine = mk(), phone = mk()
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-rev-')), hasRelayConfig: false })
  const handle = directHandler(w, { machine: 'mac', keys: machine })

  const { code } = w.createPairCode(machine.pub)
  expect((await handle(pairReq({ code, name: 'My iPhone' }, phone, machine).req, '192.168.1.5')).status).toBe(200)
  const head = (w.db.query('select max(seq) h from outbox').get() as { h: number }).h

  const started = Date.now()
  const waiting = handle(signedReq('/v1/direct/sync', { after: head, wait: 10 }, phone, machine).req, '192.168.1.5')
  await Bun.sleep(40)
  const revoked = w.revokeLocalPhone('My iPhone')
  expect(revoked).toHaveLength(1)
  const res = await waiting
  expect(res.status).toBe(401)
  expect(Date.now() - started).toBeLessThan(2000)
})

test('unix control server routes: /direct/pair-code, /direct/devices, /direct/revoke', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-ctrl-'))
  const sock = join(dir, 'watcher.sock')
  const machine = mk(), phone = mk()
  const w = new Watcher(':memory:', { home: dir, hasRelayConfig: false })
  w.key = machine.pub
  w.machine = 'ctrl-mac'
  w.directService = new DirectService(w, 'ctrl-mac', machine, 0, { discovery: false })
  const ctrl = serve(w, sock)
  try {
    const pairOut = await (await fetch('http://perch/direct/pair-code', { unix: sock, method: 'POST', body: '{}' })).json() as any
    expect(w.directService.listening).toBe(true)
    expect(pairOut.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{8}$/)
    expect(pairOut.qr_url.startsWith('perch://pair/v1?')).toBe(true)
    expect(pairOut.port).toBeGreaterThan(0)

    // Pair over real TCP socket
    const nonce = crypto.randomUUID()
    const key = phone.directKey(machine.pub)
    const raw = JSON.stringify({ sealed: directSeal(key, JSON.stringify({ code: pairOut.code, name: 'TestPhone' }), `direct-pair-req-v1\n${nonce}`) })
    const ts = String(Math.floor(Date.now() / 1000))
    const pRes = await fetch(`http://127.0.0.1:${pairOut.port}/v1/direct/pair`, {
      method: 'POST',
      headers: {
        'x-perch-phone': phone.pub,
        'x-perch-ts': ts,
        'x-perch-nonce': nonce,
        'x-perch-auth': directRequestProof(key, 'POST', '/v1/direct/pair', ts, nonce, raw),
      },
      body: raw,
    })
    expect(pRes.status).toBe(200)

    const devs = await (await fetch('http://perch/direct/devices', { unix: sock })).json() as any
    expect(devs.devices).toHaveLength(1)
    expect(devs.devices[0].name).toBe('TestPhone')

    const rev = await (await fetch('http://perch/direct/revoke', {
      unix: sock, method: 'POST', body: JSON.stringify({ target: devs.devices[0].fingerprint }),
    })).json() as any
    expect(rev.revoked).toHaveLength(1)

    const devsAfter = await (await fetch('http://perch/direct/devices', { unix: sock })).json() as any
    expect(devsAfter.devices).toHaveLength(0)
  } finally {
    w.directService.stop()
    ctrl.stop(true)
  }
})

test('watcher boots without config.json when local.json enables direct mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perch-boot-'))
  writeFileSync(join(dir, 'local.json'), JSON.stringify({ enabled: true }), { mode: 0o600 })
  const sock = join(dir, 'watcher.sock')
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../watcher.ts')], {
    env: { ...process.env, PERCH_HOME: dir, PERCH_NO_DISCOVERY: '1', PERCH_DIRECT_PORT: '0' },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    let status: any = null
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(50)
      try {
        const res = await fetch('http://perch/status', { unix: sock })
        if (res.ok) { status = await res.json(); break }
      } catch {}
    }
    expect(status).not.toBeNull()
    expect(status.direct.enabled).toBe(true)
    expect(status.direct.port).toBeGreaterThan(0)

    const info = await (await fetch(`http://127.0.0.1:${status.direct.port}/v1/direct/info`)).json() as any
    expect(info.direct_id.startsWith('dev_local_')).toBe(true)
    expect(info.device_id).toBe(info.direct_id)
    expect(info.protocol).toBe(PROTOCOL)
  } finally {
    proc.kill()
    await proc.exited
    rmSync(dir, { recursive: true, force: true })
  }
})
