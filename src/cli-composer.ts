// Read the CLI's own composer from the terminal grid.
//
// This is deliberately separate from `snapshot()` (the phone's display model): a transfer needs
// exact evidence that the input is empty, that bracketed paste is active, and that a redraw has
// not moved the screen since the token was issued. We never retain keystrokes and never infer a
// draft from a placeholder. Anything ambiguous is `unknown`, and callers decline to write.

import { randomBytes } from 'node:crypto'
import type { ComposerCell, ComposerGrid } from './screen'

export type ComposerState = 'empty' | 'draft' | 'unknown'

export type ComposerRead =
  | { state: 'empty'; layout: string; revision: number; text: '' }
  | { state: 'draft'; layout: string; revision: number; text: string }
  | { state: 'unknown'; layout: string; revision: number; text: null; reason: string }

/// Adapter hooks for one CLI build/layout. Positive evidence only: an adapter advertises transfer
/// only when it can prove an empty input and exact readback for the layout it recognized.
export interface ComposerSupport {
  /// Whether this adapter implements transfer at all. A false value is reported to the phone.
  readonly transfer: boolean
  /// Why transfer is unavailable, when it is.
  readonly reason?: string
  /// Classify the composer. `unknown` must be returned unless the layout is positively identified.
  read(grid: ComposerGrid): ComposerRead
}

/** The bracketed-paste encoding both supported CLIs accept. Control bytes are stripped so the
 *  paste cannot be terminated early; newlines and tabs survive. */
export const bracketedPaste = (text: string) =>
  `\x1b[200~${text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')}\x1b[201~`

export const MAX_TRANSFER_CHARS = 8_000
export const MAX_TRANSFER_BYTES = 16_000

const PASTE_PLACEHOLDER = /\[(?:Pasted Content|Pasted text)[^\]]*\]/i
const PASSWORD_PROMPT = /\b(?:password|passphrase)\b/i

type PromptLayout = {
  name: string
  glyph: string
}

/// Exact text of one raw row, keeping padding spaces and combining marks. Wide cells contribute
/// their character once; continuation cells are skipped.
export function rowText(row: ComposerCell[] | undefined): string {
  if (!row) return ''
  let text = ''
  for (const cell of row) {
    if (cell.cont) continue
    text += cell.ch
  }
  return text
}

/// Index of the first non-space cell at or after `from`.
function firstNonSpace(row: ComposerCell[] | undefined, from = 0): number {
  if (!row) return -1
  for (let i = from; i < row.length; i++) {
    if (row[i].cont) continue
    if (row[i].ch !== ' ') return i
  }
  return -1
}

const VERTICAL_BORDER = new Set(['│', '┃', '║', '|'])
const BORDER_ONLY = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼╎╏┆┇╌╍║═▀▄█▁▔|+\-=]+$/

/// Status/hint lines both supported CLIs draw under the composer. Only the last few rows are
/// eligible, so transcript text that happens to contain one of these words still rejects.
const FOOTER_HINTS: Record<'claude' | 'codex', RegExp> = {
  claude: /\? for shortcuts|esc to interrupt|ctrl\s*\+\s*[a-z]|shift\s*\+\s*(?:tab|enter)|accept edits|bypass|plan mode|context left|tokens|newline|⏵|⏎|📁|📊|📈|💰|🌿|🤖|⚡|🧠|🔋/u,
  codex: /\? for shortcuts|esc to interrupt|ctrl\s*\+\s*[a-z]|tab to queue|context left|model|gpt-|o[34]-|newline|openai|codex|⏎|📁|📊|📈|💰|🌿|🤖|⚡/u,
}

/// True when everything after the prompt is blank/dim, a border row, or a recognized status line
/// in the footer. Transcript output is none of those, so an unexpected line still rejects.
function tailIsKnownChrome(grid: ComposerGrid, row: number, layoutName: string): boolean {
  const family = layoutName.startsWith('claude') ? 'claude' : 'codex'
  for (let r = row + 1; r < grid.rows; r++) {
    const line = grid.lines[r] ?? []
    let hasContent = false
    let allDim = true
    for (const cell of line) {
      if (cell.cont || cell.ch === ' ') continue
      hasContent = true
      if (!cell.dim) allDim = false
    }
    if (!hasContent || allDim) continue
    const text = rowText(line).trim()
    if (BORDER_ONLY.test(text)) continue
    if (r >= grid.rows - 3 && text.length <= 120 && FOOTER_HINTS[family].test(text)) continue
    return false
  }
  return true
}

/// The glyph's cell, allowing a framed composer (`│ ❯ … │`) where a border or padding precedes
/// it. Anything else before the glyph means this is not a live input row.
function glyphColumn(row: ComposerCell[], glyph: string): number {
  for (let i = 0; i < Math.min(row.length, 4); i++) {
    const cell = row[i]
    if (!cell || cell.cont) continue
    if (cell.ch === glyph) return i
    if (cell.ch === ' ' || VERTICAL_BORDER.has(cell.ch)) continue
    return -1
  }
  return -1
}

function readWithLayout(
  grid: ComposerGrid,
  layout: PromptLayout,
): ComposerRead {
  const unknown = (reason: string): ComposerRead => ({
    state: 'unknown', layout: layout.name, revision: grid.revision, text: null, reason,
  })
  if (!grid.settled) return unknown('The terminal is still drawing.')
  if (grid.menu) return unknown('A terminal menu is open.')
  if (!grid.bracketedPaste) return unknown('Bracketed paste is not active.')
  // The composer must be at or above the caret. A caret elsewhere means a continuation row or a
  // different widget; do not guess which row owns the input.
  const cursorRow = grid.cursor.row
  const promptRow = findPromptRow(grid, layout.glyph, cursorRow)
  if (promptRow < 0) return unknown(`No ${layout.name} composer found.`)
  if (cursorRow !== promptRow) {
    return unknown('The draft wraps across lines; continue at the laptop.')
  }
  const row = grid.lines[promptRow]
  const promptCol = glyphColumn(row, layout.glyph)
  if (promptCol < 0) return unknown(`No ${layout.name} composer found.`)
  // A framed composer (`│ ❯ … │`) puts a border cell before the glyph; treat a trailing border
  // cell as the end of the input rather than part of it.
  const framed = row.slice(0, promptCol).some((cell) => VERTICAL_BORDER.has(cell.ch))
  // The glyph is followed by exactly one author-space in both layouts. If it is not, the row is
  // probably an echoed transcript line and not the live input.
  let textStart = promptCol + 1
  if (row[textStart]?.ch === ' ') textStart++
  if (textStart >= grid.cols) return unknown('The composer is clipped at the right edge.')
  if (grid.cursor.col >= grid.cols) return unknown('The caret is clipped at the right edge.')
  if (!tailIsKnownChrome(grid, promptRow, layout.name)) return unknown('Unrecognized content below the composer.')

  // Slicing must stay in cell coordinates. `rowText` skips continuation cells, so using a string
  // index would drift by one for every wide character (CJK, emoji) and pull trailing padding into
  // the readback. Map each cell to its text instead; a continuation cell maps to nothing.
  const cells = row.map((cell) => (cell.cont ? '' : cell.ch))
  const promptText = cells.slice(Math.max(0, promptCol)).join('')
  if (PASSWORD_PROMPT.test(promptText)) return unknown('This prompt asks for a secret.')

  let lastNonSpace = -1
  let typed = false
  for (let c = textStart; c < grid.cols; c++) {
    const cell = row[c]
    if (!cell || cell.cont) continue
    if (framed && VERTICAL_BORDER.has(cell.ch)) break
    if (cell.ch === ' ') continue
    lastNonSpace = c
    if (!cell.dim) typed = true
  }
  const raw = lastNonSpace >= textStart
    ? cells.slice(textStart, lastNonSpace + 1).join('')
    : ''

  if (PASTE_PLACEHOLDER.test(raw)) return unknown('The CLI collapsed the pasted text.')

  // Spaces past the prompt cannot be distinguished from padding. The caret only sits there if
  // the user typed them, so treat that as an ambiguous draft rather than an empty input.
  if (!typed && grid.cursor.col > textStart) {
    return unknown('Blank input cannot be distinguished from typed spaces.')
  }
  if (!typed && lastNonSpace < textStart) {
    return { state: 'empty', layout: layout.name, revision: grid.revision, text: '' }
  }
  if (!typed) {
    // A dim placeholder is not user input. The caret at the prompt start proves it is a hint.
    if (grid.cursor.col <= textStart) {
      return { state: 'empty', layout: layout.name, revision: grid.revision, text: '' }
    }
    return unknown('Only a hint is visible, but the caret is not at its start.')
  }
  return { state: 'draft', layout: layout.name, revision: grid.revision, text: raw }
}

/// The last prompt row at or above the caret, with no other candidate between it and the caret.
function findPromptRow(grid: ComposerGrid, glyph: string, cursorRow: number): number {
  if (cursorRow < 0 || cursorRow >= grid.rows) return -1
  const row = grid.lines[cursorRow]
  if (glyphColumn(row, glyph) >= 0) return cursorRow
  return -1
}

const CLAUDE_LAYOUTS: PromptLayout[] = [
  { name: 'claude-2.x', glyph: '❯' },
]

const CODEX_LAYOUTS: PromptLayout[] = [
  { name: 'codex-0.x', glyph: '›' },
]

function readerFor(layouts: PromptLayout[], unavailable?: string): ComposerSupport {
  return {
    transfer: !unavailable,
    ...(unavailable ? { reason: unavailable } : {}),
    read(grid: ComposerGrid): ComposerRead {
      if (unavailable) {
        return { state: 'unknown', layout: 'unavailable', revision: grid.revision, text: null, reason: unavailable }
      }
      // Try each known layout; a positive classification wins. When none matches, report the
      // first layout's reason (the caller only shows that the composer could not be identified).
      let fallback: ComposerRead | null = null
      for (const layout of layouts) {
        const read = readWithLayout(grid, layout)
        if (read.state !== 'unknown') return read
        fallback ??= read
      }
      return fallback ?? { state: 'unknown', layout: 'unknown', revision: grid.revision, text: null, reason: 'No known composer layout.' }
    },
  }
}

export const claudeComposer = readerFor(CLAUDE_LAYOUTS)
export const codexComposer = readerFor(CODEX_LAYOUTS)

/// Adds typed text from an older editor and marks transfer unavailable with a clear reason.
export const unavailableComposer = (reason: string): ComposerSupport => readerFor([], reason)

/// Validate text before it reaches a terminal. Returns the exact string (never normalized) or a
/// reason to decline. Slash commands and inline shell are refused: they run on the laptop instead
/// of becoming an editable draft.
export function validateTransferText(value: unknown): { ok: true; text: string } | { ok: false; reason: string } {
  if (typeof value !== 'string') return { ok: false, reason: 'No draft text was sent.' }
  if (!value.trim()) return { ok: false, reason: 'The draft is empty.' }
  if (value.length > MAX_TRANSFER_CHARS) return { ok: false, reason: 'The draft is too long to transfer.' }
  if (Buffer.byteLength(value, 'utf8') > MAX_TRANSFER_BYTES) return { ok: false, reason: 'The draft is too long to transfer.' }
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) {
    return { ok: false, reason: 'The draft contains unsupported control characters.' }
  }
  if (PASTE_PLACEHOLDER.test(value)) return { ok: false, reason: 'The draft contains collapsed paste text.' }
  const first = value.trimStart()[0]
  if (first === '/' || first === '!') {
    return { ok: false, reason: 'Commands cannot be continued on the laptop. Send them from the phone.' }
  }
  return { ok: true, text: value }
}

/// Whether a read proves exactly the text this operation wrote. `read` must be a `draft` whose
/// extracted text matches byte-for-byte; anything else is uncertain and preserves both copies.
export function readbackMatches(read: ComposerRead, text: string): boolean {
  return read.state === 'draft' && read.text === text
}

/// Tokens held by one launcher. A token is single-use, bound to the observed revision and the
/// local input counter, and invalidated wholesale by any local key. Nothing here is persisted.
export class ComposerTokens {
  private readonly tokens = new Map<string, { revision: number; localInput: number; expires: number }>()

  constructor(private readonly now: () => number = Date.now) {}

  issue(revision: number, localInput: number, expires: number): string {
    this.prune()
    if (this.tokens.size >= 8) {
      const oldest = this.tokens.keys().next().value
      if (oldest) this.tokens.delete(oldest)
    }
    const token = randomBytes(32).toString('base64url')
    this.tokens.set(token, { revision, localInput, expires })
    return token
  }

  /// Consumes a token unconditionally: even a failed precondition must not leave it usable.
  consume(token: string): { revision: number; localInput: number; expires: number } | null {
    const record = this.tokens.get(token)
    this.tokens.delete(token)
    return record ?? null
  }

  /// Any local key invalidates remote ownership immediately.
  invalidate() {
    this.tokens.clear()
  }

  prune(now = this.now()) {
    for (const [token, record] of this.tokens) if (record.expires <= now) this.tokens.delete(token)
  }

  get size() { return this.tokens.size }
}

export const COMPOSER_PROTOCOL = 1
