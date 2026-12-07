import type { ILink, ILinkProvider, Terminal } from 'ghostty-web'
import {
  escapeTerminalPattern,
  terminalTextBlock,
} from './project-terminal-text'

interface ProjectFiles {
  root: string
  paths: readonly string[]
}

/** Match only catalogued project files; terminal text never becomes an arbitrary path. */
export function projectTerminalFileLinks(
  terminal: Terminal,
  project: () => ProjectFiles | null,
  open: (path: string, line: number, column: number) => void
): ILinkProvider {
  let previous: ProjectFiles | null = null
  let expression: RegExp | null = null
  return {
    provideLinks(row, callback) {
      const files = project()
      if (!files) {
        callback(undefined)
        return
      }
      if (files !== previous) {
        previous = files
        const names = [...files.paths]
          .sort((left, right) => right.length - left.length)
          .map(escapeTerminalPattern)
        expression = names.length
          ? new RegExp(
              `(^|[\\s("'\x60\\[={])((?:${escapeTerminalPattern(files.root.replace(/\/$/, ''))}/|\\./)?(${names.join('|')}))(?::([0-9]+)(?::([0-9]+))?)?(?=$|[\\s)"'\x60\\],;])`,
              'gu'
            )
          : null
      }
      const text = terminalTextBlock(terminal, row)
      const links: ILink[] = []
      if (text && expression)
        for (const match of text.text.matchAll(expression)) {
          const path = match[3]
          const line = Number(match[4] ?? 1),
            column = Number(match[5] ?? 1)
          if (
            !path ||
            !Number.isSafeInteger(line) ||
            !Number.isSafeInteger(column) ||
            line < 1 ||
            column < 1
          )
            continue
          const start = (match.index ?? 0) + (match[1]?.length ?? 0)
          const end = (match.index ?? 0) + match[0].length - 1
          const from = text.cells[start],
            to = text.cells[end]
          if (!from || !to || row < from.row || row > to.row) continue
          links.push({
            text: match[0].slice(match[1]?.length ?? 0),
            range: {
              start: { x: from.start, y: from.row },
              end: { x: to.end - 1, y: to.row },
            },
            activate: event => {
              if (
                event.metaKey &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.shiftKey
              )
                open(path, line, column)
            },
          })
        }
      callback(links.length ? links : undefined)
    },
  }
}
