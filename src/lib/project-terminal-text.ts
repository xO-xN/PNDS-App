import type { Terminal } from 'ghostty-web'

export interface TerminalTextRow {
  text: string
  /** UTF-16 offsets map back to terminal cells, including complete graphemes. */
  columns: number[]
  ends: number[]
  wrapped: boolean
}

export interface TerminalTextCell {
  row: number
  start: number
  end: number
}

/** Wrapped flags identify a continuation from the previous screen row.
 * The pinned ABI has no wrap metadata for older scrollback rows. */
export function terminalTextBlock(terminal: Terminal, row: number) {
  let first = row
  let line = terminalTextRow(terminal, first)
  while (line?.wrapped && first > 0) line = terminalTextRow(terminal, --first)
  let text = ''
  const cells: TerminalTextCell[] = []
  let last = first
  for (
    let current = first;
    current < terminal.buffer.active.length;
    current++
  ) {
    const next = current === first ? line : terminalTextRow(terminal, current)
    if (!next || (current > first && !next.wrapped)) break
    text += next.text
    cells.push(
      ...next.columns.map((start, index) => ({
        row: current,
        start,
        end: next.ends[index] ?? start + 1,
      }))
    )
    last = current
  }
  return { text, cells, last }
}

export function terminalTextRow(
  terminal: Terminal,
  row: number
): TerminalTextRow | null {
  const vt = terminal.wasmTerm
  if (!vt) return null
  const history = vt.isAlternateScreen() ? 0 : vt.getScrollbackLength()
  const cells =
    row < history ? vt.getScrollbackLine(row) : vt.getLine(row - history)
  if (!cells) return null
  const result: TerminalTextRow = {
    text: '',
    columns: [],
    ends: [],
    wrapped: row >= history && vt.isRowWrapped(row - history),
  }
  for (const [column, cell] of cells.entries()) {
    if (!cell.width) continue
    const text = cell.grapheme_len
      ? row < history
        ? vt.getScrollbackGraphemeString(row, column)
        : vt.getGraphemeString(row - history, column)
      : cell.codepoint
        ? String.fromCodePoint(cell.codepoint)
        : ' '
    result.text += text
    for (let units = text.length; units > 0; units--) {
      result.columns.push(column)
      result.ends.push(column + cell.width)
    }
  }
  return result
}

export const escapeTerminalPattern = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
