import { expect, test } from 'bun:test'
import {
  bracketedPaste,
  claudeComposer,
  codexComposer,
  ComposerTokens,
  readbackMatches,
  validateTransferText,
  type ComposerRead,
} from '../src/cli-composer'
import type { ComposerCell, ComposerGrid } from '../src/screen'

const cell = (ch: string, dim = false): ComposerCell => ({ ch, cont: false, dim })

function makeGrid(opts: {
  text?: string
  cursor?: number
  glyph?: string
  dimText?: boolean
  bracketedPaste?: boolean
  settled?: boolean
  menu?: boolean
  footer?: string
  secondLine?: string
  cursorRow?: number
  cols?: number
} = {}): ComposerGrid {
  const cols = opts.cols ?? 80
  const rows = 12
  const lines: ComposerCell[][] = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => cell(' ')),
  )
  const glyph = opts.glyph ?? '❯'
  const composer = `${glyph} ${opts.text ?? ''}`
  const target = opts.cursorRow ?? (opts.footer || opts.secondLine ? rows - 2 : rows - 1)
  for (let i = 0; i < composer.length && i < cols; i++) {
    lines[target][i] = cell(composer[i], (opts.dimText ?? false) && i >= 2)
  }
  if (opts.footer) {
    for (let i = 0; i < opts.footer.length && i < cols; i++) {
      lines[rows - 1][i] = cell(opts.footer[i], true)
    }
  }
  if (opts.secondLine) {
    for (let i = 0; i < opts.secondLine.length && i < cols; i++) {
      lines[rows - 1][i] = cell(opts.secondLine[i])
    }
  }
  return {
    cols,
    rows,
    cursor: { row: target, col: opts.cursor ?? (2 + (opts.text?.length ?? 0)) },
    version: 10,
    revision: 42,
    bracketedPaste: opts.bracketedPaste ?? true,
    settled: opts.settled ?? true,
    menu: opts.menu ?? false,
    appCursor: false,
    lines,
  }
}

const expectUnknown = (read: ComposerRead) => {
  expect(read.state).toBe('unknown')
  if (read.state === 'unknown') expect(read.reason.length).toBeGreaterThan(0)
}

test('claude: an empty composer with the caret after the prompt is empty', () => {
  const read = claudeComposer.read(makeGrid({ cursor: 2 }))
  expect(read).toMatchObject({ state: 'empty', layout: 'claude-2.x', text: '' })
})

test('claude: a dim placeholder is a hint, not a draft', () => {
  const read = claudeComposer.read(makeGrid({ text: 'Try "fix a bug"', dimText: true, cursor: 2 }))
  expect(read.state).toBe('empty')
})

test('claude: typed text is a draft and its exact text is returned', () => {
  const read = claudeComposer.read(makeGrid({ text: 'Phone draft 你好', cursor: 18 }))
  expect(read).toMatchObject({ state: 'draft', layout: 'claude-2.x', text: 'Phone draft 你好' })
})

test('claude: wide characters read back exactly without trailing padding', () => {
  const grid = makeGrid({ cursor: 9 })
  const target = grid.rows - 1
  for (let i = 0; i < grid.cols; i++) grid.lines[target][i] = cell(' ')
  grid.lines[target][0] = cell('❯')
  grid.lines[target][1] = cell(' ')
  // A wide glyph owns two cells; the continuation cell carries no text. Slicing by string index
  // instead of cell index would include the padding to the right.
  grid.lines[target][2] = cell('你')
  grid.lines[target][3] = { ch: '', cont: true, dim: false }
  grid.lines[target][4] = cell('好')
  grid.lines[target][5] = { ch: '', cont: true, dim: false }
  grid.lines[target][6] = cell('a')
  grid.lines[target][7] = cell('b')
  grid.lines[target][8] = cell('c')
  const read = claudeComposer.read(grid)
  expect(read).toMatchObject({ state: 'draft', text: '你好abc' })
})

function gridWithRows(rows: string[], cursorRow: number, cursorCol: number): ComposerGrid {
  const cols = 80
  const lines: ComposerCell[][] = Array.from({ length: 12 }, () =>
    Array.from({ length: cols }, () => cell(' ')),
  )
  rows.forEach((line, r) => {
    for (let i = 0; i < line.length && i < cols; i++) lines[r][i] = cell(line[i])
  })
  return {
    cols,
    rows: 12,
    cursor: { row: cursorRow, col: cursorCol },
    version: 10,
    revision: 42,
    bracketedPaste: true,
    settled: true,
    menu: false,
    appCursor: false,
    lines,
  }
}

test('claude: a framed composer with a border row and shortcut hint is recognized', () => {
  const grid = gridWithRows([
    '│ ❯                 │',
    '╰───────────────────╯',
    '  ? for shortcuts',
  ], 9, 4)
  for (const [row, text] of grid.lines.map((line, r) => [r, line] as const)) {
    if (row !== 9) continue
    for (let i = 0; i < text.length; i++) grid.lines[row][i] = cell(i === 0 || i === 20 ? '│' : ' ')
  }
  grid.lines[9][2] = cell('❯')
  grid.lines[9][3] = cell(' ')
  const read = claudeComposer.read(grid)
  expect(read).toMatchObject({ state: 'empty', layout: 'claude-2.x', text: '' })
})

test('claude: the real status and permissions footer is recognized', () => {
  // Captured from Claude Code 2.1.318 on 2026-12-18: border below the composer, then a status
  // line with emoji segments and a bypass-permissions hint.
  const grid = gridWithRows([
    ...Array(8).fill(''),
    '❯',
    '────────────────────────────────────────────────────────────────',
    '  📁 perch | 🤖 deepseek-v4-1-flash-261017[1m] | 🌿 main⚡ | 📊 [████░░░░░░░░░░░] 28.0% (275812/1000k) | 💰 ¥5509.398',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
  ], 8, 2)
  const read = claudeComposer.read(grid)
  expect(read).toMatchObject({ state: 'empty', layout: 'claude-2.x', text: '' })
})

test('claude: a framed draft reads back exactly', () => {
  const grid = gridWithRows([
    ...Array(9).fill(''),
    '│ ❯ Phone draft     │',
    '╰───────────────────╯',
    '  ? for shortcuts',
  ], 9, 15)
  const read = claudeComposer.read(grid)
  expect(read).toMatchObject({ state: 'draft', text: 'Phone draft' })
})

test('codex: a non-dim hint line below the composer is recognized', () => {
  const grid = gridWithRows([
    ...Array(9).fill(''),
    '› Phone draft',
    '  tab to queue a message',
  ], 9, 13)
  const read = codexComposer.read(grid)
  expect(read).toMatchObject({ state: 'draft', text: 'Phone draft' })
})

test('footer text is not classified; any chrome under the composer is accepted', () => {
  // Versions and themes change the footer freely. The composer is identified by the cursor on the
  // prompt row and its bottom position, never by the footer's words.
  const grid = gridWithRows([
    ...Array(9).fill(''),
    '› Phone draft',
    '  a brand new status line from a future build',
  ], 9, 13)
  expect(codexComposer.read(grid)).toMatchObject({ state: 'draft', text: 'Phone draft' })
})

test('a composer above the footer region is not treated as live input', () => {
  const grid = gridWithRows([
    ...Array(5).fill(''),
    '› Phone draft',
    '  status',
  ], 5, 13)
  expectUnknown(codexComposer.read(grid))
})

test('a second prompt glyph below the composer is ambiguous', () => {
  const grid = gridWithRows([
    ...Array(9).fill(''),
    '› Phone draft',
    '› another prompt',
  ], 9, 13)
  expectUnknown(codexComposer.read(grid))
})

test('claude: the non-breaking author-space is padding, not a draft', () => {
  const grid = gridWithRows([...Array(9).fill(''), '❯\u00a0', '────', '  ? for shortcuts'], 9, 2)
  expect(claudeComposer.read(grid)).toMatchObject({ state: 'empty', text: '' })
})

test('the composer revision ignores spinner and status churn but tracks the input', () => {
  const base = makeGrid({ cursor: 2 })
  const churned = makeGrid({ cursor: 2 })
  churned.revision = base.revision + 50_000
  churned.version = base.version + 1
  churned.lines[0][0] = cell('x') // a spinner redraw above the composer
  const a = claudeComposer.read(base)
  const b = claudeComposer.read(churned)
  expect(a.revision).toBe(b.revision)
  const typed = makeGrid({ text: 'hi', cursor: 4 })
  expect(claudeComposer.read(typed).revision).not.toBe(a.revision)
})

test('claude: dim text with the caret after it is a draft awaiting repaint', () => {
  // A fresh bracketed paste can show dim cells before the CLI repaints; the caret has already
  // moved to the end, unlike a hint whose caret sits at its start.
  const read = claudeComposer.read(makeGrid({ text: 'Phone draft', dimText: true, cursor: 13 }))
  expect(read).toMatchObject({ state: 'draft', text: 'Phone draft' })
})

test('claude: typed spaces with a moved caret are ambiguous', () => {
  expectUnknown(claudeComposer.read(makeGrid({ text: '   ', cursor: 5 })))
})

test('claude: a dim hint with a caret inside it is ambiguous', () => {
  expectUnknown(claudeComposer.read(makeGrid({ text: 'Try "fix a bug"', dimText: true, cursor: 9 })))
})

test('claude: collapsed paste placeholders are refused', () => {
  expectUnknown(claudeComposer.read(makeGrid({ text: '[Pasted Content 3354 chars]', cursor: 31 })))
})

test('claude: bracketed paste must be active', () => {
  expectUnknown(claudeComposer.read(makeGrid({ bracketedPaste: false, cursor: 2 })))
})

test('claude: a menu or an unsettled frame is unknown', () => {
  expectUnknown(claudeComposer.read(makeGrid({ menu: true, cursor: 2 })))
  expectUnknown(claudeComposer.read(makeGrid({ settled: false, cursor: 2 })))
})

test('claude: a caret on a wrapped continuation row is unknown', () => {
  expectUnknown(claudeComposer.read(makeGrid({ cursorRow: 4, cursor: 3 })))
})

test('claude: a password prompt is never a composer', () => {
  expectUnknown(claudeComposer.read(makeGrid({ text: 'Password:', cursor: 11 })))
})

test('codex uses its own prompt glyph', () => {
  const read = codexComposer.read(makeGrid({ glyph: '›', cursor: 2 }))
  expect(read).toMatchObject({ state: 'empty', layout: 'codex-0.x', text: '' })
  expectUnknown(claudeComposer.read(makeGrid({ glyph: '›', cursor: 2 })))
})

test('a dim CLI footer below the composer does not hide an empty input', () => {
  const read = claudeComposer.read(makeGrid({ cursor: 2, footer: '? for shortcuts' }))
  expect(read.state).toBe('empty')
})

test('bracketed paste never lets control bytes terminate the paste', () => {
  expect(bracketedPaste('a\x1b[201~b\nc')).toBe('\x1b[200~a[201~b\nc\x1b[201~')
})

test('a transfer is paste-only: no Enter, no flush and no editing keys', () => {
  const bytes = bracketedPaste('Phone draft 你好\nSecond line')
  expect(bytes.startsWith('\x1b[200~')).toBe(true)
  expect(bytes.endsWith('\x1b[201~')).toBe(true)
  expect(bytes).not.toContain('\r')
  expect(bytes).not.toContain('\x1b[A')
  expect(bytes).not.toContain('\x1b[3~')
  expect(bytes).not.toContain('\x1b[D')
})

test('transfer text rejects control characters, commands and collapsed pastes', () => {
  expect(validateTransferText('')).toEqual({ ok: false, reason: 'The draft is empty.' })
  expect(validateTransferText('   ')).toEqual({ ok: false, reason: 'The draft is empty.' })
  expect(validateTransferText('/compact').ok).toBe(false)
  expect(validateTransferText('  !ls').ok).toBe(false)
  expect(validateTransferText('line\r\nnext').ok).toBe(false)
  expect(validateTransferText('bell\x07').ok).toBe(false)
  expect(validateTransferText('[Pasted text #1]').ok).toBe(false)
  expect(validateTransferText('x'.repeat(8_001)).ok).toBe(false)
})

test('transfer text preserves exact whitespace and Unicode', () => {
  const text = '  Phone draft 你好 \nSecond line\t'
  expect(validateTransferText(text)).toEqual({ ok: true, text })
})

test('a transfer token is single-use and bound to the observed state', () => {
  let now = 1_000
  const tokens = new ComposerTokens(() => now)
  const token = tokens.issue(7, 3, 2_000)
  expect(tokens.consume(token)).toEqual({ revision: 7, localInput: 3, expires: 2_000 })
  // A second consume never succeeds, even before the deadline.
  expect(tokens.consume(token)).toBeNull()
})

test('a local key invalidates every outstanding token immediately', () => {
  const tokens = new ComposerTokens()
  const first = tokens.issue(1, 0, Date.now() + 10_000)
  const second = tokens.issue(1, 0, Date.now() + 10_000)
  expect(tokens.size).toBe(2)
  tokens.invalidate()
  expect(tokens.size).toBe(0)
  expect(tokens.consume(first)).toBeNull()
  expect(tokens.consume(second)).toBeNull()
})

test('expired tokens are pruned and never authorize a write', () => {
  let now = 1_000
  const tokens = new ComposerTokens(() => now)
  const token = tokens.issue(1, 0, 1_500)
  now = 1_501
  tokens.prune()
  expect(tokens.size).toBe(0)
  expect(tokens.consume(token)).toBeNull()
})

test('at most eight tokens are retained', () => {
  const tokens = new ComposerTokens()
  const first = tokens.issue(1, 0, Date.now() + 10_000)
  for (let i = 0; i < 9; i++) tokens.issue(1, 0, Date.now() + 10_000)
  expect(tokens.size).toBe(8)
  expect(tokens.consume(first)).toBeNull()
})

test('readback is applied only for exact draft text', () => {
  expect(readbackMatches({ state: 'draft', layout: 'l', revision: 1, text: 'abc' }, 'abc')).toBe(true)
  expect(readbackMatches({ state: 'draft', layout: 'l', revision: 1, text: 'abc ' }, 'abc')).toBe(false)
  expect(readbackMatches({ state: 'empty', layout: 'l', revision: 1, text: '' }, 'abc')).toBe(false)
  expect(readbackMatches({
    state: 'unknown', layout: 'l', revision: 1, text: null, reason: 'x',
  }, 'abc')).toBe(false)
})
