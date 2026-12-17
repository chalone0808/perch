// A small VT100/xterm screen model for the launcher's PTY.
//
// The phone's terminal menu sheet needs the *visible* screen, not the raw output stream. Claude
// Code renders with Ink, which positions the cursor and erases lines rather than printing a
// plain transcript. This keeps the cell grid the PTY would show, with just enough of the escape
// grammar to track text, highlights, scrolling, resizing and the alternate screen. It is
// deliberately dependency-free: the client is installed as a bare Bun tree.

export type ScreenLine = { text: string; highlight: boolean; selected: boolean }

export type ScreenSnapshot = {
  cols: number
  rows: number
  cursor: { row: number; col: number }
  version: number
  appCursor: boolean
  /// A terminal dialog is open. Claude Code draws the same background tint behind the selected
  /// menu row and behind user messages in the transcript, so a highlighted row is not enough;
  /// this is detected from the dialog's key-hint footer at the bottom of the screen.
  menu: boolean
  lines: ScreenLine[]
}

/// A raw cell, used by the composer reader. Unlike `snapshot()` this keeps trailing spaces,
/// combining marks and style bits that distinguish a dim placeholder from typed text.
export type ComposerCell = { ch: string; cont: boolean; dim: boolean }

export type ComposerGrid = {
  cols: number
  rows: number
  cursor: { row: number; col: number }
  /// Full-screen redraw counter (what `snapshot().version` reports).
  version: number
  /// Advances for any cursor movement, style/mode change, erase or redraw. A composer token is
  /// bound to this so a redraw between prepare and write invalidates it.
  revision: number
  /// DECSET 2004. Both supported CLIs enable bracketed paste while accepting input.
  bracketedPaste: boolean
  /// True when the parser is between escape/UTF-8 bytes, so the grid is not a settled frame.
  settled: boolean
  menu: boolean
  appCursor: boolean
  lines: ComposerCell[][]
}

type Cell = { ch: string; highlight: boolean; cont?: boolean; dim?: boolean }

const blank = (): Cell => ({ ch: ' ', highlight: false })

/// Continuation bytes still needed to finish the last UTF-8 sequence, carried across chunks.
/// TextDecoder holds those bytes back, so the grid is a frame that is still arriving and cannot
/// be used as positive evidence.
function utf8NeedAfter(bytes: Uint8Array, need = 0): number {
  let remaining = need
  for (const byte of bytes) {
    if (remaining > 0) {
      if ((byte & 0xc0) === 0x80) { remaining--; continue }
      remaining = 0 // malformed split: the decoder emits a replacement and starts over
    }
    if ((byte & 0x80) === 0) continue
    remaining = (byte & 0xe0) === 0xc0 ? 1
      : (byte & 0xf0) === 0xe0 ? 2
      : (byte & 0xf8) === 0xf0 ? 3
      : 0
  }
  return remaining
}

// A terminal column is one or two cells wide. Combining marks take none, CJK/emoji take two.
// This is not a full East Asian Width table; it covers what CLI text and menus actually use.
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0
  if (cp === 0) return 0
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d
  ) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2
  return 1
}

export class TerminalScreen {
  private _cols: number
  private _rows: number
  private main: Cell[][] = []
  private alt: Cell[][] | null = null
  private usingAlt = false
  private row = 0
  private col = 0
  private saved: { row: number; col: number } | null = null
  private autowrap = true
  private appCursor = false
  private bracketedPaste = false
  private inverse = false
  private background = false
  private dim = false
  private version = 1
  private revision = 1
  private utf8Need = 0
  private decoder = new TextDecoder()
  private state: 'ground' | 'esc' | 'escSeq' | 'csi' | 'osc' = 'ground'
  private params = ''
  private oscEsc = false

  constructor(cols: number, rows: number) {
    this._cols = Math.max(1, Math.floor(cols))
    this._rows = Math.max(1, Math.floor(rows))
    this.reset()
  }

  get cols() { return this._cols }
  get rows() { return this._rows }

  private reset() {
    this.main = this.blankGrid()
    this.alt = null
    this.usingAlt = false
    this.row = 0
    this.col = 0
    this.saved = null
  }

  private blankGrid(): Cell[][] {
    return Array.from({ length: this._rows }, () => Array.from({ length: this._cols }, blank))
  }

  private grid(): Cell[][] {
    return this.usingAlt ? this.alt! : this.main
  }

  private touch() {
    this.version++
    this.revision++
  }

  /// The raw grid for the composer reader. Every cell is retained (including padding spaces and
  /// combining marks) and the parse state tells the caller whether the frame is settled.
  composerGrid(): ComposerGrid {
    const snap = this.snapshot()
    return {
      cols: this._cols,
      rows: this._rows,
      cursor: snap.cursor,
      version: snap.version,
      revision: this.revision,
      bracketedPaste: this.bracketedPaste,
      settled: this.state === 'ground' && this.utf8Need === 0,
      menu: snap.menu,
      appCursor: snap.appCursor,
      lines: this.grid().map((row) => row.map((cell) => ({
        ch: cell.ch,
        cont: cell.cont === true,
        dim: cell.dim === true,
      }))),
    }
  }

  writeBytes(data: Uint8Array | string) {
    if (typeof data === 'string') {
      this.utf8Need = 0
      this.write(data)
      return
    }
    this.utf8Need = utf8NeedAfter(data, this.utf8Need)
    this.write(this.decoder.decode(data, { stream: true }))
  }

  write(text: string) {
    for (const ch of text) this.char(ch)
  }

  resize(cols: number, rows: number) {
    const nextCols = Math.max(1, Math.floor(cols))
    const nextRows = Math.max(1, Math.floor(rows))
    if (nextCols === this._cols && nextRows === this._rows) return
    const fit = (grid: Cell[][]): Cell[][] =>
      Array.from({ length: nextRows }, (_, r) => {
        const old = grid[r] ?? []
        return Array.from({ length: nextCols }, (_, c) => old[c] ?? blank())
      })
    this.main = fit(this.main)
    if (this.alt) this.alt = fit(this.alt)
    this._cols = nextCols
    this._rows = nextRows
    this.row = Math.min(this.row, nextRows - 1)
    this.col = Math.min(this.col, nextCols - 1)
    this.touch()
  }

  snapshot(): ScreenSnapshot {
    const grid = this.grid()
    const lines: ScreenLine[] = []
    for (let r = 0; r < this._rows; r++) {
      const cells = grid[r]
      let text = ''
      let selected = false
      for (let c = 0; c < this._cols; c++) {
        const cell = cells[c]
        if (cell.cont) continue
        text += cell.ch
        if (cell.highlight) selected = true
      }
      // `selected` is the SGR-only selection signal (used for reveal and the close hint);
      // `highlight` also covers the ordinary `❯` input prompt for display.
      text = text.replace(/\s+$/, '')
      const caret = text.trimStart().startsWith('❯')
      lines.push({ text, highlight: selected || caret, selected })
    }
    let last = lines.length - 1
    while (last > 0 && !lines[last].text && !lines[last].highlight) last--
    const visible = lines.slice(0, last + 1)
    // A dialog replaces the composer with a key-hint footer ("↑/↓ to move  Enter to continue
    // Esc to cancel"). The ordinary prompt footer says "? for shortcuts", so a cancel/close
    // hint near the bottom is the reliable signal that a menu is still open.
    const tail = visible.slice(-4).map((line) => line.text)
    const menuFooter = /\besc\b.{0,60}\b(?:cancel|close|back|exit)\b/i
    // Test the lines joined both ways: a narrow terminal can wrap a hint mid-word.
    const menu = menuFooter.test(tail.join(' ')) || menuFooter.test(tail.join(''))
    // Without an open dialog a tinted row is just a transcript user message; do not let it
    // masquerade as a menu selection.
    if (!menu) for (const line of visible) line.selected = false
    return {
      cols: this._cols,
      rows: this._rows,
      cursor: { row: this.row, col: this.col },
      version: this.version,
      appCursor: this.appCursor,
      menu,
      lines: visible,
    }
  }

  private char(ch: string) {
    if (this.state === 'osc') {
      if (ch === '\x07') { this.state = 'ground'; return }
      if (this.oscEsc) {
        this.oscEsc = false
        if (ch === '\\') this.state = 'ground'
        return
      }
      if (ch === '\x1b') this.oscEsc = true
      return
    }
    if (this.state === 'esc') {
      this.state = 'ground'
      if (ch === '[') { this.state = 'csi'; this.params = ''; return }
      if (ch === ']') { this.state = 'osc'; this.oscEsc = false; return }
      if (ch === '7') { this.saved = { row: this.row, col: this.col }; return }
      if (ch === '8') { if (this.saved) { this.row = this.saved.row; this.col = this.saved.col }; return }
      if (ch === 'D') { this.lineFeed(); return }
      if (ch === 'E') { this.lineFeed(); this.col = 0; return }
      if (ch === 'M') { this.reverseIndex(); return }
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x20 && code <= 0x2f) { this.state = 'escSeq'; return }
      return
    }
    if (this.state === 'escSeq') {
      // An escape sequence with intermediate bytes, e.g. ESC ( B (select US-ASCII) or ESC # 8.
      // The final byte is part of the sequence; printing it leaked the "B" at the start of
      // Claude Code's selected rewind row.
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x20 && code <= 0x2f) return
      this.state = 'ground'
      return
    }
    if (this.state === 'csi') {
      if (ch === '\x1b') { this.state = 'esc'; return }
      const code = ch.codePointAt(0) ?? 0
      if (code >= 0x40 && code <= 0x7e) { this.final(ch); return }
      if (this.params.length < 64) this.params += ch
      return
    }
    if (ch === '\x1b') { this.state = 'esc'; return }
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) { this.control(ch); return }
    this.put(ch)
  }

  private control(ch: string) {
    if (ch === '\r') { this.col = 0; this.touch() }
    else if (ch === '\n') this.lineFeed()
    else if (ch === '\b') { this.col = Math.max(0, this.col - 1); this.touch() }
    else if (ch === '\t') { this.col = Math.min(this._cols - 1, (Math.floor(this.col / 8) + 1) * 8); this.touch() }
  }

  private put(ch: string) {
    const width = charWidth(ch)
    // A combining mark takes no column: attach it to the cell it modifies instead of dropping it.
    // The composer reader must compare exact text, and a dropped accent would change the bytes.
    if (width === 0) {
      const cells = this.grid()[this.row]
      let c = Math.min(this.col - 1, this._cols - 1)
      while (c > 0 && cells[c]?.cont) c--
      if (c >= 0 && cells[c]) cells[c] = { ...cells[c], ch: cells[c].ch + ch }
      this.touch()
      return
    }
    if (this.autowrap && this.col + width > this._cols) {
      this.lineFeed()
      this.col = 0
    }
    if (this.col >= this._cols) this.col = this._cols - 1
    const cells = this.grid()[this.row]
    const highlight = this.inverse || this.background
    cells[this.col] = { ch, highlight, ...(this.dim ? { dim: true } : {}) }
    if (width === 2 && this.col + 1 < this._cols) {
      cells[this.col + 1] = { ch: '', highlight, cont: true, ...(this.dim ? { dim: true } : {}) }
    }
    this.col = Math.min(this._cols, this.col + width)
    this.touch()
  }

  private lineFeed() {
    this.row++
    this.touch()
    if (this.row >= this._rows) {
      this.scrollUp(1)
      this.row = this._rows - 1
    }
  }

  private reverseIndex() {
    if (this.row > 0) { this.row--; return }
    const grid = this.grid()
    grid.pop()
    grid.unshift(Array.from({ length: this._cols }, blank))
    this.touch()
  }

  private scrollUp(n: number) {
    const grid = this.grid()
    for (let i = 0; i < n; i++) {
      grid.shift()
      grid.push(Array.from({ length: this._cols }, blank))
    }
    this.touch()
  }

  private scrollDown(n: number) {
    const grid = this.grid()
    for (let i = 0; i < n; i++) {
      grid.pop()
      grid.unshift(Array.from({ length: this._cols }, blank))
    }
    this.touch()
  }

  private erase(row: number, from: number, to: number) {
    const cells = this.grid()[row]
    if (!cells) return
    for (let c = Math.max(0, from); c < Math.min(this._cols, to); c++) cells[c] = blank()
    this.touch()
  }

  private eraseLine(mode: number) {
    if (mode === 1) this.erase(this.row, 0, this.col + 1)
    else if (mode === 2) this.erase(this.row, 0, this._cols)
    else this.erase(this.row, this.col, this._cols)
  }

  private eraseDisplay(mode: number) {
    if (mode === 1) {
      for (let r = 0; r < this.row; r++) this.erase(r, 0, this._cols)
      this.erase(this.row, 0, this.col + 1)
    } else if (mode === 2) {
      for (let r = 0; r < this._rows; r++) this.erase(r, 0, this._cols)
    } else {
      this.erase(this.row, this.col, this._cols)
      for (let r = this.row + 1; r < this._rows; r++) this.erase(r, 0, this._cols)
    }
  }

  private insertLines(n: number) {
    const grid = this.grid()
    for (let i = 0; i < n; i++) grid.splice(this.row, 0, Array.from({ length: this._cols }, blank))
    grid.length = this._rows
    this.touch()
  }

  private deleteLines(n: number) {
    const grid = this.grid()
    for (let i = 0; i < n; i++) grid.splice(this.row, 1)
    for (let i = grid.length; i < this._rows; i++) grid.push(Array.from({ length: this._cols }, blank))
    this.touch()
  }

  private deleteChars(n: number) {
    const cells = this.grid()[this.row]
    cells.splice(this.col, n)
    while (cells.length < this._cols) cells.push(blank())
    this.touch()
  }

  private insertChars(n: number) {
    const cells = this.grid()[this.row]
    cells.splice(this.col, 0, ...Array.from({ length: n }, blank))
    cells.length = this._cols
    this.touch()
  }

  private final(ch: string) {
    const raw = this.params
    this.params = ''
    this.state = 'ground'
    const priv = raw.startsWith('?') ? '?' : raw.startsWith('>') ? '>' : ''
    const body = priv ? raw.slice(1) : raw
    const parts = body === '' ? [] : body.split(';').map((p) => (p === '' ? 0 : Number(p)))
    const n = Math.max(1, parts[0] || 1)
    switch (ch) {
      case 'A': this.row = Math.max(0, this.row - n); break
      case 'B': this.row = Math.min(this._rows - 1, this.row + n); break
      case 'C': this.col = Math.min(this._cols - 1, this.col + n); break
      case 'D': this.col = Math.max(0, this.col - n); break
      case 'E': this.row = Math.min(this._rows - 1, this.row + n); this.col = 0; break
      case 'F': this.row = Math.max(0, this.row - n); this.col = 0; break
      case 'G': case '`': this.col = Math.min(this._cols - 1, Math.max(0, n - 1)); break
      case 'd': this.row = Math.min(this._rows - 1, Math.max(0, n - 1)); break
      case 'H': case 'f':
        this.row = Math.min(this._rows - 1, Math.max(0, (parts[0] || 1) - 1))
        this.col = Math.min(this._cols - 1, Math.max(0, (parts[1] || 1) - 1))
        break
      case 'J': this.eraseDisplay(parts[0] || 0); break
      case 'K': this.eraseLine(parts[0] || 0); break
      case 'L': this.insertLines(n); break
      case 'M': this.deleteLines(n); break
      case 'P': this.deleteChars(n); break
      case '@': this.insertChars(n); break
      case 'X': this.erase(this.row, this.col, this.col + n); break
      case 'S': this.scrollUp(n); break
      case 'T': this.scrollDown(n); break
      case 's': this.saved = { row: this.row, col: this.col }; break
      case 'u': if (this.saved) { this.row = this.saved.row; this.col = this.saved.col }; break
      case 'm': this.sgr(parts); break
      case 'h': case 'l':
        if (priv === '?') this.privateMode(parts, ch === 'h')
        break
      default: break
    }
    if ('ABCDEFGH`df'.includes(ch)) this.touch()
  }

  private sgr(parts: number[]) {
    if (parts.length === 0) parts = [0]
    let touched = false
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      if (p === 0) { this.inverse = false; this.background = false; this.dim = false; touched = true }
      else if (p === 2) { this.dim = true; touched = true }
      else if (p === 22) { this.dim = false; touched = true }
      else if (p === 7) this.inverse = true
      else if (p === 27) this.inverse = false
      else if (p === 49) this.background = false
      else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) this.background = true
      else if (p === 48) {
        this.background = true
        const mode = parts[i + 1]
        if (mode === 5) i += 2
        else if (mode === 2) i += 4
      } else if (p === 38) {
        const mode = parts[i + 1]
        if (mode === 5) i += 2
        else if (mode === 2) i += 4
      }
    }
    if (touched) this.touch()
  }

  private privateMode(parts: number[], on: boolean) {
    for (const p of parts) {
      if (p === 1) { this.appCursor = on; this.touch() }
      else if (p === 7) { this.autowrap = on; this.touch() }
      else if (p === 2004) { this.bracketedPaste = on; this.touch() }
      else if (p === 47 || p === 1047 || p === 1049) {
        if (on && !this.usingAlt) {
          this.saved = { row: this.row, col: this.col }
          this.usingAlt = true
          this.alt = this.blankGrid()
          this.row = 0
          this.col = 0
          this.touch()
        } else if (!on && this.usingAlt) {
          this.usingAlt = false
          this.alt = null
          if (this.saved) { this.row = this.saved.row; this.col = this.saved.col }
          this.touch()
        }
      }
    }
  }
}
