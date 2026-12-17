import { test, expect } from 'bun:test'
import { encodeQR, renderQRTerminal } from '../src/qr'

function expectFinder(m: boolean[][], r0: number, c0: number) {
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const dark = dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
      expect(m[r0 + dr]![c0 + dc]).toBe(dark)
    }
  }
}

test('encodes version 1 (21x21) with valid finder, timing, and dark module patterns', () => {
  const m = encodeQR('HELLO')
  expect(m.length).toBe(21)
  expect(m.every((row) => row.length === 21)).toBe(true)

  // Three finder patterns
  expectFinder(m, 0, 0)
  expectFinder(m, 0, 14)
  expectFinder(m, 14, 0)

  // Timing patterns on row 6 and col 6
  for (let i = 8; i < 13; i++) {
    expect(m[6]![i]).toBe(i % 2 === 0)
    expect(m[i]![6]).toBe(i % 2 === 0)
  }

  // Dark module at (4*v + 9, 8) = (13, 8)
  expect(m[13]![8]).toBe(true)
})

test('auto-selects smallest version across boundaries (v1 -> v2 -> v7 -> v15)', () => {
  // Version 1-L byte mode holds up to 17 bytes
  expect(encodeQR('a'.repeat(17)).length).toBe(21)
  // 18 bytes requires version 2 (25x25), with alignment pattern at (18, 18)
  const v2 = encodeQR('a'.repeat(18))
  expect(v2.length).toBe(25)
  expect(v2[18]![18]).toBe(true)
  expect(v2[17]![17]).toBe(false)
  expect(v2[16]![16]).toBe(true)

  // 140 bytes requires version 7 (45x45, version info present)
  const v7 = encodeQR('b'.repeat(140))
  expect(v7.length).toBe(45)
  expectFinder(v7, 0, 0)
  expectFinder(v7, 0, 38)
  expectFinder(v7, 38, 0)
  expect(v7[45 - 8]![8]).toBe(true)

  // 500 bytes fits in version 15 (77x77)
  const v15 = encodeQR('c'.repeat(500))
  expect(v15.length).toBe(77)
  expect(v15[77 - 8]![8]).toBe(true)

  // Exceeding version 15-L capacity throws
  expect(() => encodeQR('d'.repeat(530))).toThrow()
})

test('encodes realistic perch://pair/v1 URL cleanly', () => {
  const url = 'perch://pair/v1?n=MacBook-Pro&i=dev_local_0123456789abcdef&k=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&h=MacBook.local%2C192.168.1.42&p=8789&c=23456-789ABCDE'
  const m = encodeQR(url)
  expect(m.length).toBeGreaterThanOrEqual(37)
  expect(m.length).toBeLessThanOrEqual(57)
  expectFinder(m, 0, 0)
  expectFinder(m, 0, m.length - 7)
  expectFinder(m, m.length - 7, 0)
})

test('renderQRTerminal uses explicit black-on-white ANSI colors, quiet zone, and half-blocks', () => {
  const m = encodeQR('PERCH')
  const rendered = renderQRTerminal(m)
  const lines = rendered.split('\n')
  const expectedCols = m.length + 4 // 2-module quiet zone on each side
  const expectedLines = Math.ceil((m.length + 4) / 2)
  expect(lines.length).toBe(expectedLines)
  for (const line of lines) {
    expect(line.startsWith('\x1b[30;47m')).toBe(true)
    expect(line.endsWith('\x1b[0m')).toBe(true)
    const inner = line.slice('\x1b[30;47m'.length, -'\x1b[0m'.length)
    expect(inner.length).toBe(expectedCols)
    expect(/^[█▀▄ ]+$/.test(inner)).toBe(true)
  }
  // Top quiet-zone row (rows 0 and 1 are both white) must be all spaces
  expect(lines[0]!.slice('\x1b[30;47m'.length, -'\x1b[0m'.length)).toBe(' '.repeat(expectedCols))
})
