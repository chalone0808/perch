// Direct-sync compression and the relay sender's capability learning. Fixtures are synthetic.
import { test, expect } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { Watcher, directHandler, type Msg } from '../src/watcher'
import { Keys, directRequestProof, directResponseProof, sameProof } from '../src/e2e'
import { GZIP_THRESHOLD, gzipBytes, gzipSavesEnough, parseAcceptEncoding, ungzipSingleMember } from '../src/compression'

const mk = () => new Keys(generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' }) as any)
const msg = (type: string, body: any, session_id = 's1', id = crypto.randomUUID()): Msg => ({ id, type, session_id, body, ts: '' })
const waitFor = async (fn: () => boolean, ms = 3000) => {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (fn()) return true
    await Bun.sleep(10)
  }
  return false
}

const setup = () => {
  const phone = mk(), machine = mk()
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-compress-')) })
  const sent: string[] = []
  w.keyDelay = 0
  w.keys = async (_sock, data) => (sent.push(data), true)
  w.sessionStart({ session_id: 's1', cwd: '/x', keys: '/tmp/k.sock' })
  w.receive(msg('presence', { away: true }, null as any))
  w.set('phones', JSON.stringify([{ name: 'iPhone', pubkey: phone.pub }]))
  w.db.run(
    `insert into paired_phones (pubkey, name, e2e, phone_echo, token_hash, created, last_seen, baseline, revoked)
     values (?, 'iPhone', 2, 1, 'hash', ?, ?, 0, 0)`,
    [phone.pub, Date.now(), Date.now()],
  )
  w.db.run('insert into phone_cursors (pubkey, cursor) values (?, 0)', [phone.pub])
  w.db.run('delete from outbox')
  const handle = directHandler(w, { machine: 'mac', keys: machine })
  const req = (path: string, body: string | Uint8Array, opts: {
    nonce?: string; ts?: string; ae?: string; ce?: string; key?: Buffer; phone?: string; auth?: string
  } = {}) => {
    const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body)
    const ts = opts.ts ?? String(Math.floor(Date.now() / 1000))
    const nonce = opts.nonce ?? crypto.randomUUID()
    const key = opts.key ?? phone.directKey(machine.pub)
    return new Request(`http://laptop${path}`, {
      method: 'POST',
      headers: {
        'x-perch-phone': opts.phone ?? phone.pub,
        'x-perch-ts': ts,
        'x-perch-nonce': nonce,
        'x-perch-auth': opts.auth ?? directRequestProof(key, 'POST', path, ts, nonce, bytes),
        ...(opts.ae ? { 'accept-encoding': opts.ae } : {}),
        ...(opts.ce ? { 'content-encoding': opts.ce } : {}),
      },
      body: bytes,
    })
  }
  const cursor = () => (w.db.query('select cursor from phone_cursors where pubkey = ?').get(phone.pub) as any)?.cursor ?? 0
  return { w, phone, machine, sent, handle, req, cursor }
}

const decode = (raw: Uint8Array) => Buffer.from(ungzipSingleMember(raw, 1_048_576)).toString('utf8')

test('the shared helpers agree on negotiation and thresholds', () => {
  expect(parseAcceptEncoding('gzip, identity')).toEqual({ gzip: true, identity: true })
  expect(parseAcceptEncoding('identity;q=0')).toEqual({ gzip: false, identity: false })
  expect(parseAcceptEncoding('gzip, identity;q=0')).toEqual({ gzip: true, identity: false })
  expect(parseAcceptEncoding(null)).toEqual({ gzip: false, identity: true })
  expect(gzipSavesEnough(GZIP_THRESHOLD - 1, 10)).toBe(false)
  // 1,024 bytes saving 500 clears both 128 bytes and 10%; saving 90 does not.
  expect(gzipSavesEnough(1024, 524)).toBe(true)
  expect(gzipSavesEnough(1024, 934)).toBe(false)
})

test('direct responses gzip only when negotiated, and the proof covers the decoded bytes', async () => {
  const { w, phone, machine, handle, req } = setup()
  w.emit('agent_reply', 's1', { text: 'x'.repeat(6000) })
  const nonce = crypto.randomUUID()
  const gz = await handle(req('/v1/direct/sync', JSON.stringify({ after: 0, wait: 0 }), {
    nonce, ae: 'gzip, identity',
  }), '192.168.1.9')
  expect(gz.status).toBe(200)
  expect(gz.headers.get('content-encoding')).toBe('gzip')
  expect(gz.headers.get('vary')).toBe('Accept-Encoding')
  expect(gz.headers.get('cache-control')).toBe('no-store')
  const raw = new Uint8Array(await gz.arrayBuffer())
  expect(raw[0]).toBe(0x1f)
  expect(raw[1]).toBe(0x8b)
  const text = decode(raw)
  expect(sameProof(gz.headers.get('x-perch-auth')!, directResponseProof(phone.directKey(machine.pub), nonce, Buffer.from(text)))).toBe(true)
  const body = JSON.parse(text)
  expect(phone.open('up', body.inbox[0], [machine.pub])?.body).toEqual({ text: 'x'.repeat(6000) })

  const identityRes = await handle(req('/v1/direct/sync', JSON.stringify({ after: 0, wait: 0 }), {
    ae: 'identity',
  }), '192.168.1.9')
  expect(identityRes.headers.get('content-encoding')).toBeNull()
  expect(identityRes.headers.get('vary')).toBe('Accept-Encoding')
})

test('a direct 406 is returned before a prompt is delivered', async () => {
  const { w, phone, machine, sent, handle, req } = setup()
  const m = msg('prompt', { text: 'must not run' })
  m.machine = 'mac'
  const res = await handle(req('/v1/direct/sync', JSON.stringify({
    after: 0, wait: 0, outbox: [{ ...m, body: phone.seal('down', m, [machine.pub]) }],
  }), { ae: 'gzip;q=0, identity;q=0' }), '192.168.1.9')
  expect(res.status).toBe(406)
  expect(res.headers.get('content-encoding')).toBeNull()
  await Bun.sleep(30)
  expect(sent).toEqual([])
})

test('the identity probe advertises upload gzip inside the signed response only', async () => {
  const { phone, machine, handle, req } = setup()
  const nonce = crypto.randomUUID()
  let res = await handle(req('/v1/direct/sync', JSON.stringify({ after: 0, wait: 0, want_upload_gzip_v1: true }), {
    ae: 'identity', nonce,
  }), '192.168.1.9')
  const text = await res.text()
  const body = JSON.parse(text)
  expect(body.upload_gzip_v1).toBe(true)
  expect(sameProof(res.headers.get('x-perch-auth')!, directResponseProof(
    phone.directKey(machine.pub), nonce, Buffer.from(text)))).toBe(true)

  res = await handle(req('/v1/direct/sync', JSON.stringify({ after: 0, wait: 0 }), { ae: 'identity' }), '192.168.1.9')
  expect((await res.json() as any).upload_gzip_v1).toBeUndefined()
})

test('the gzip route verifies the proof over transmitted bytes and delivers once', async () => {
  const { w, phone, machine, sent, handle, req, cursor } = setup()
  const m = msg('prompt', { text: 'carry on' })
  m.machine = 'mac'
  const body = JSON.stringify({ after: 0, wait: 0, outbox: [{ ...m, body: phone.seal('down', m, [machine.pub]) }] })
  const wire = new Uint8Array(gzipSync(Buffer.from(body)))
  const nonce = crypto.randomUUID()
  const res = await handle(req('/v1/direct/sync/gzip', wire, { ce: 'gzip', nonce, ae: 'identity' }), '192.168.1.9')
  expect(res.status).toBe(200)
  expect((await res.json() as any).acked).toEqual([m.id])
  expect(await waitFor(() => sent.some((s) => s.includes('carry on')))).toBe(true)
  expect(cursor()).toBe(0)

  // The same nonce is a replay, even though the bytes and proof are valid.
  const replay = await handle(req('/v1/direct/sync/gzip', wire, { ce: 'gzip', nonce }), '192.168.1.9')
  expect(replay.status).toBe(401)
})

test('gzip route rejections never deliver a message', async () => {
  const { phone, machine, sent, handle, req, cursor } = setup()
  const m = msg('prompt', { text: 'must not run' })
  m.machine = 'mac'
  const body = JSON.stringify({ after: 0, wait: 0, outbox: [{ ...m, body: phone.seal('down', m, [machine.pub]) }] })
  const wire = new Uint8Array(gzipSync(Buffer.from(body)))
  const ts = String(Math.floor(Date.now() / 1000))
  const nonce = crypto.randomUUID()
  const inflatedProof = directRequestProof(phone.directKey(machine.pub), 'POST', '/v1/direct/sync/gzip', ts, nonce, Buffer.from(body))
  let res = await handle(req('/v1/direct/sync/gzip', wire, { ce: 'gzip', ts, nonce, auth: inflatedProof }), '192.168.1.9')
  expect(res.status).toBe(401)

  res = await handle(req('/v1/direct/sync', wire, { ce: 'gzip' }), '192.168.1.9')
  expect(res.status).toBe(415)
  res = await handle(req('/v1/direct/sync/gzip', wire), '192.168.1.9')
  expect(res.status).toBe(415)
  res = await handle(req('/v1/direct/sync/gzip', wire, { ce: 'gzip, gzip' }), '192.168.1.9')
  expect(res.status).toBe(415)
  res = await handle(req('/v1/direct/sync/gzip', wire.subarray(0, wire.length - 4), { ce: 'gzip' }), '192.168.1.9')
  expect(res.status).toBe(400)
  res = await handle(req('/v1/direct/sync/gzip', new Uint8Array(Buffer.concat([wire, gzipSync(Buffer.from('x'))])), { ce: 'gzip' }), '192.168.1.9')
  expect(res.status).toBe(400)
  // Valid gzip, invalid UTF-8.
  res = await handle(req('/v1/direct/sync/gzip', new Uint8Array(gzipSync(Buffer.from([0xff, 0xfe, 0xfd]))), { ce: 'gzip' }), '192.168.1.9')
  expect(res.status).toBe(400)

  const huge = new Uint8Array(gzipSync(Buffer.from(JSON.stringify({
    after: 0, wait: 0, outbox: [{ ...m, body: { text: 'q'.repeat(1_100_000) } }],
  }))))
  res = await handle(req('/v1/direct/sync/gzip', huge, { ce: 'gzip' }), '192.168.1.9')
  expect(res.status).toBe(413)

  await Bun.sleep(30)
  expect(sent).toEqual([])
  expect(cursor()).toBe(0)
})

test('relay upload gzip is learned from a successful response and used for a large batch', async () => {
  const machine = mk()
  const phone = mk()
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-relay-gzip-')), env: {} })
  const phones = [{ name: 'iPhone', pubkey: phone.pub }]
  w.set('phones', JSON.stringify(phones))
  const seen: { gzip: boolean; body: any }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const wire = new Uint8Array(await req.arrayBuffer())
      const gzip = req.headers.get('content-encoding') === 'gzip'
      const body = JSON.parse(gzip ? decode(wire) : Buffer.from(wire).toString())
      seen.push({ gzip, body })
      return Response.json({
        acked: (body.outbox ?? []).map((m: any) => m.id), inbox: [], cursor: 0, phones, relay_protocol: 7,
      }, { headers: { 'x-perch-sync-upload': 'gzip-v1' } })
    },
  })
  try {
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    expect(await waitFor(() => seen.length >= 1)).toBe(true)
    w.emit('agent_reply', 's1', { text: 'y'.repeat(4000) })
    expect(await waitFor(() => seen.some((s) => s.gzip && s.body.outbox?.length))).toBe(true)
    const gz = seen.find((s) => s.gzip && s.body.outbox?.length)!
    expect(gz.body.outbox[0].type).toBe('agent_reply')
  } finally {
    server.stop(true)
  }
})

test('an old relay that rejects gzip gets one identity retry with the same message ids', async () => {
  const machine = mk()
  const phone = mk()
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-relay-old-')), env: {} })
  const phones = [{ name: 'iPhone', pubkey: phone.pub }]
  w.set('phones', JSON.stringify(phones))
  const seen: { gzip: boolean; rejected: boolean; ids: string[] }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const wire = new Uint8Array(await req.arrayBuffer())
      const gzip = req.headers.get('content-encoding') === 'gzip'
      const body = JSON.parse(gzip ? decode(wire) : Buffer.from(wire).toString())
      const ids = (body.outbox ?? []).map((m: any) => m.id)
      if (gzip) {
        // Behave like an old relay: the generic JSON parser sees gzip and answers 400.
        seen.push({ gzip, rejected: true, ids })
        return new Response(JSON.stringify({ error: 'bad json' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      seen.push({ gzip, rejected: false, ids })
      return Response.json({ acked: ids, inbox: [], cursor: 0, phones, relay_protocol: 7 },
        { headers: { 'x-perch-sync-upload': 'gzip-v1' } })
    },
  })
  try {
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    expect(await waitFor(() => seen.length >= 1)).toBe(true)
    w.emit('agent_reply', 's1', { text: 'w'.repeat(4000) })
    expect(await waitFor(() => seen.some((s) => s.rejected), 4000)).toBe(true)
    const rejected = seen.find((s) => s.rejected)!
    const retry = seen.slice(seen.indexOf(rejected) + 1).find((s) => !s.gzip && s.ids.length > 0)
    expect(retry).toBeDefined()
    expect(retry!.ids).toEqual(rejected.ids)
  } finally {
    server.stop(true)
  }
})

test('Bun decodes the gzip fixture produced by the Swift encoder', () => {
  // Generated by `Gzip.encode` in PerchCore's SyncCompressionTests.
  const hex = '1f8b08000000000000030b482d4ace50082ecf4c2b5148afca2c5048cbac28292d4ab55278b277c1d3a57b751432527372f275140c0c8d8c4d4ccdcc2d2cf5b800bf940b2635000000'
  const plain = 'Perch Swift gzip fixture: 你好, hello, 0123456789.\n'
  expect(Buffer.from(ungzipSingleMember(new Uint8Array(Buffer.from(hex, 'hex')), 1024)).toString('utf8')).toBe(plain)
})

test('relay upload gzip splits a 413 without reordering rows', async () => {
  const machine = mk()
  const phone = mk()
  const w = new Watcher(':memory:', { home: mkdtempSync(join(tmpdir(), 'perch-relay-split-')), env: {} })
  const phones = [{ name: 'iPhone', pubkey: phone.pub }]
  w.set('phones', JSON.stringify(phones))
  const batches: string[][] = []
  const ackedIds: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const wire = new Uint8Array(await req.arrayBuffer())
      const gzip = req.headers.get('content-encoding') === 'gzip'
      const body = JSON.parse(gzip ? decode(wire) : Buffer.from(wire).toString())
      const ids = (body.outbox ?? []).map((m: any) => m.id)
      batches.push(ids)
      if (ids.length > 1) return new Response(JSON.stringify({ error: 'too large' }), { status: 413, headers: { 'content-type': 'application/json' } })
      ackedIds.push(...ids)
      return Response.json({ acked: ids, inbox: [], cursor: 0, phones, relay_protocol: 7 },
        { headers: { 'x-perch-sync-upload': 'gzip-v1' } })
    },
  })
  try {
    w.emit('agent_reply', 's1', { text: 'a'.repeat(3000) })
    w.emit('agent_reply', 's1', { text: 'b'.repeat(3000) })
    w.emit('agent_reply', 's1', { text: 'c'.repeat(3000) })
    const order = (w.db.query('select id from outbox order by seq').all() as { id: string }[]).map((r) => r.id)
    void w.sync({ server: `http://localhost:${server.port}`, token: 't' }, machine)
    expect(await waitFor(() => batches.length >= 1)).toBe(true)
    expect(await waitFor(() => ackedIds.length === 3, 5000)).toBe(true)
    const sent = batches.filter((ids) => ids.length > 0)
    expect(sent.some((ids) => ids.length === 3)).toBe(true)
    expect(sent.some((ids) => ids.length === 2)).toBe(true)
    // Each retried batch keeps the original outbox order; rows may repeat across 413 attempts.
    const at = new Map(order.map((id, i) => [id, i]))
    for (const ids of sent) {
      const positions = ids.map((id) => at.get(id)!)
      expect(positions.every((p, i) => i === 0 || p > positions[i - 1]!)).toBe(true)
    }
    expect(new Set(sent.flat())).toEqual(new Set(order))
    expect(new Set(ackedIds)).toEqual(new Set(order))
  } finally {
    server.stop(true)
  }
})

test('the Bun proof hash preserves its identity vectors while accepting bytes', () => {
  const key = Buffer.alloc(32, 7)
  const asString = directRequestProof(key, 'POST', '/v1/direct/sync', '1700000000', 'nonce', 'hello 你好')
  const asBytes = directRequestProof(key, 'POST', '/v1/direct/sync', '1700000000', 'nonce', Buffer.from('hello 你好', 'utf8'))
  expect(asString).toBe(asBytes)
  expect(directResponseProof(key, 'nonce', 'hello 你好')).toBe(directResponseProof(key, 'nonce', Buffer.from('hello 你好')))
})
