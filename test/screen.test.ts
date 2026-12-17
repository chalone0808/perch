import { test, expect } from 'bun:test'
import { TerminalScreen, charWidth } from '../src/screen'

const screen = (text: string, cols = 20, rows = 5) => {
  const s = new TerminalScreen(cols, rows)
  s.write(text)
  return s
}
const lines = (s: TerminalScreen) => s.snapshot().lines.map((l) => l.text)

test('plain text keeps its rows and trims trailing blanks', () => {
  const s = screen('hello\r\nworld')
  expect(lines(s)).toEqual(['hello', 'world'])
  expect(s.snapshot().cursor).toEqual({ row: 1, col: 5 })
})

test('csi cursor moves and erase-line replace a menu row', () => {
  // Ink redraws in place: go up two rows, clear the line, write the new selection.
  const s = screen('one\r\ntwo\r\nthree\x1b[1A\r\x1b[2Ktwo *')
  expect(lines(s)).toEqual(['one', 'two *', 'three'])
})

test('erase-display clears the visible grid', () => {
  const s = screen('one\r\ntwo\x1b[2J')
  expect(lines(s)).toEqual([''])
})

test('autowrap and scrolling keep the newest rows', () => {
  const s = screen('abcdef\r\nghijkl\r\nmnopqr', 5, 2)
  expect(lines(s)).toEqual(['mnopq', 'r'])
})

test('inverse and background sgr mark a selected row and 0 resets it', () => {
  // A tinted row alone is not a menu: Claude Code also tints transcript user messages.
  const s = screen('\x1b[7m> Restore code\x1b[0m\r\n  Restore conversation\r\nEsc to cancel', 40)
  expect(s.snapshot().menu).toBe(true)
  expect(s.snapshot().lines[0]).toEqual({ text: '> Restore code', highlight: true, selected: true })
  expect(s.snapshot().lines[1]).toEqual({ text: '  Restore conversation', highlight: false, selected: false })

  const plain = screen('\x1b[7m> Restore code\x1b[0m\r\n  Restore conversation', 40)
  expect(plain.snapshot().menu).toBe(false)
  expect(plain.snapshot().lines[0]).toEqual({ text: '> Restore code', highlight: true, selected: false })
})

test('extended background colors also mark a highlight', () => {
  const s = screen('\x1b[48;5;236mselected\x1b[49m\r\nplain')
  expect(s.snapshot().lines[0].highlight).toBe(true)
  expect(s.snapshot().lines[1].highlight).toBe(false)
})

test('a caret selects a row even without sgr', () => {
  const s = screen('\r\n❯ checkpoint one')
  expect(s.snapshot().lines[1]).toEqual({ text: '❯ checkpoint one', highlight: true, selected: false })
})

test('wide characters take two cells and do not shift the row', () => {
  expect(charWidth('你')).toBe(2)
  expect(charWidth('a')).toBe(1)
  const s = screen('a你b', 10, 2)
  expect(s.snapshot().lines[0]).toEqual({ text: 'a你b', highlight: false, selected: false })
})

test('alternate screen swaps buffers and restores the main one', () => {
  const s = screen('main')
  s.write('\x1b[?1049h')
  expect(lines(s)).toEqual([''])
  s.write('menu')
  expect(lines(s)).toEqual(['menu'])
  s.write('\x1b[?1049l')
  expect(lines(s)).toEqual(['main'])
})

test('chunk-split utf-8 decodes across writes', () => {
  const s = new TerminalScreen(10, 2)
  const bytes = new TextEncoder().encode('café')
  s.writeBytes(bytes.slice(0, 4))
  s.writeBytes(bytes.slice(4))
  expect(lines(s)).toEqual(['café'])
})

test('tab and backspace move the cursor without printing', () => {
  const s = screen('a\tb\bc')
  expect(lines(s)).toEqual(['a       c'])
})

test('decckm and autowrap private modes are tracked', () => {
  const s = screen('\x1b[?1h')
  expect(s.snapshot().appCursor).toBe(true)
  s.write('\x1b[?1l')
  expect(s.snapshot().appCursor).toBe(false)
})

test('resize preserves the top-left content and updates the size', () => {
  const s = screen('abcd\r\n ef', 10, 4)
  s.resize(4, 2)
  expect(s.snapshot()).toMatchObject({ cols: 4, rows: 2 })
  expect(lines(s)).toEqual(['abcd', ' ef'])
})

test('version changes when the screen changes, not for a no-op', () => {
  const s = screen('one')
  const v = s.snapshot().version
  s.write('\x1b[2K')
  expect(s.snapshot().version).toBeGreaterThan(v)
  const still = s.snapshot().version
  s.write('')
  expect(s.snapshot().version).toBe(still)
})

test('insert/delete lines and chars are supported', () => {
  const s = screen('one\r\ntwo\x1b[1;2H\x1b[1P')
  expect(lines(s)).toEqual(['oe', 'two'])
  s.write('\x1b[2;1H\x1b[1L')
  expect(lines(s)).toEqual(['oe', '', 'two'])
  s.write('\x1b[2;1H\x1b[1M')
  expect(lines(s)).toEqual(['oe', 'two'])
})


test('charset escape sequences do not leak their final byte', () => {
  const s = screen('\x1b(Bone\x1b)0\r\ntwo')
  expect(lines(s)).toEqual(['one', 'two'])
})

test('a dialog footer marks a menu; transcript tints and the prompt caret do not', () => {
  const menu = screen('\x1b[7mselected\x1b[0m\r\n↑/↓ to move  Enter to continue  Esc to cancel')
  expect(menu.snapshot().menu).toBe(true)
  expect(menu.snapshot().lines[0].selected).toBe(true)

  const transcript = screen('\x1b[48;5;236m  my earlier prompt\x1b[49m\r\nreply\r\n❯ prompt')
  expect(transcript.snapshot().menu).toBe(false)
  expect(transcript.snapshot().lines.every((line) => !line.selected)).toBe(true)

  const compact = screen('list\r\nesc to close')
  expect(compact.snapshot().menu).toBe(true)
})

test('the composer grid surfaces an incomplete UTF-8 tail as unsettled', () => {
  const s = new TerminalScreen(10, 3)
  s.writeBytes(new TextEncoder().encode('❯ '))
  expect(s.composerGrid().settled).toBe(true)
  s.writeBytes(new Uint8Array([0xe4])) // first byte of 你; the decoder holds it back
  expect(s.composerGrid().settled).toBe(false)
  s.writeBytes(new Uint8Array([0xbd, 0xa0]))
  expect(s.composerGrid().settled).toBe(true)
  expect(s.composerGrid().lines[0].map((c) => c.ch).join('').trimEnd()).toBe('❯ 你')
})

test('cursor-only movement advances the composer revision', () => {
  const s = screen('❯ ')
  const before = s.snapshot().version
  const revision = s.composerGrid().revision
  s.write('\x1b[C')
  expect(s.snapshot().version).toBeGreaterThanOrEqual(before)
  expect(s.composerGrid().revision).toBeGreaterThan(revision)
})
