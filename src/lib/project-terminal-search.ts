import type { ITheme, Terminal } from 'ghostty-web'
import {
  escapeTerminalPattern,
  terminalTextBlock,
} from './project-terminal-text'

export interface TerminalSearchResult {
  current: number
  total: number
}
interface Part {
  row: number
  start: number
  end: number
}
interface Match {
  parts: Part[]
}

/** A disposable search view; output stays in VT, never in React or a second log. */
export function createProjectTerminalSearch(
  terminal: Terminal,
  host: HTMLElement,
  themeOverride?: ITheme
) {
  const selection = themeOverride
    ? (themeOverride.selectionBackground ?? '#7e9bb0')
    : 'var(--pnds-terminal-selection-background, #7e9bb0)'
  const cursor = themeOverride
    ? (themeOverride.cursor ?? themeOverride.foreground ?? '#777')
    : 'var(--pnds-terminal-cursor, #777)'
  const layer = document.createElement('div')
  layer.dataset.terminalSearchHighlights = ''
  layer.setAttribute('aria-hidden', 'true')
  Object.assign(layer.style, {
    position: 'absolute',
    overflow: 'hidden',
    pointerEvents: 'none',
    zIndex: '2',
  })
  host.append(layer)
  let query = ''
  let matches: Match[] = []
  let current = -1
  let listener: ((result: TerminalSearchResult) => void) | null = null
  let owner: object | null = null
  let published: TerminalSearchResult | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let scroll: ReturnType<Terminal['onScroll']> | undefined
  let visible = true
  let updatingViewport = false
  const updateViewport = (update: () => void) => {
    updatingViewport = true
    try {
      update()
    } finally {
      updatingViewport = false
    }
  }
  const paint = () => {
    if (!query || !terminal.renderer || !terminal.wasmTerm) {
      layer.replaceChildren()
      return
    }
    const canvas = terminal.renderer.getCanvas()
    const metrics = terminal.renderer.getMetrics()
    Object.assign(layer.style, {
      left: `${canvas.offsetLeft}px`,
      top: `${canvas.offsetTop}px`,
      width: `${terminal.cols * metrics.width}px`,
      height: `${terminal.rows * metrics.height}px`,
    })
    const history =
      terminal.buffer.active.type === 'normal'
        ? terminal.wasmTerm.getScrollbackLength()
        : 0
    const top = history - Math.floor(terminal.getViewportY())
    const marks = document.createDocumentFragment()
    for (const [index, match] of matches.entries())
      for (const part of match.parts) {
        const row = part.row - top
        if (row < 0 || row >= terminal.rows) continue
        const mark = document.createElement('span')
        mark.dataset.terminalSearchMatch =
          index === current ? 'current' : 'other'
        Object.assign(mark.style, {
          position: 'absolute',
          left: `${part.start * metrics.width}px`,
          top: `${row * metrics.height}px`,
          width: `${(part.end - part.start) * metrics.width}px`,
          height: `${metrics.height}px`,
          background: `color-mix(in srgb, ${selection} 45%, transparent)`,
          outline: index === current ? `1px solid ${cursor}` : 'none',
          outlineOffset: '-1px',
        })
        marks.append(mark)
      }
    layer.replaceChildren(marks)
  }
  const publish = () => {
    const result = { current: current + 1, total: matches.length }
    if (
      published?.current === result.current &&
      published.total === result.total
    )
      return
    published = result
    listener?.(result)
  }
  const presentResults = (navigate: boolean) => {
    const match = navigate ? matches[current]?.parts[0] : undefined
    if (
      match &&
      terminal.wasmTerm &&
      terminal.buffer.active.type === 'normal'
    ) {
      const history = terminal.wasmTerm.getScrollbackLength()
      updateViewport(() =>
        terminal.scrollToLine(
          Math.max(0, history - match.row + Math.floor(terminal.rows / 2))
        )
      )
    }
    paint()
    publish()
  }
  const scan = () => {
    const selected = matches[current]?.parts[0]
    matches = []
    if (query) {
      const expression = new RegExp(escapeTerminalPattern(query), 'giu')
      for (let row = 0; row < terminal.buffer.active.length; ) {
        const block = terminalTextBlock(terminal, row)
        for (const match of block.text.matchAll(expression)) {
          const cells = block.cells.slice(
            match.index,
            match.index + match[0].length
          )
          const parts: Part[] = []
          for (const cell of cells) {
            const last = parts.at(-1)
            if (last?.row === cell.row) last.end = cell.end
            else parts.push({ ...cell })
          }
          if (parts.length) matches.push({ parts })
        }
        row = Math.max(row + 1, block.last + 1)
      }
    }
    current = selected
      ? matches.findIndex(
          match =>
            match.parts[0]?.row === selected.row &&
            match.parts[0]?.start === selected.start
        )
      : -1
    if (current < 0) current = matches.length - 1
  }
  const stopPresentation = () => {
    clearTimeout(timer)
    timer = undefined
    scroll?.dispose()
    scroll = undefined
    layer.replaceChildren()
  }
  const startPresentation = (navigate: boolean) => {
    if (!visible || !query) return
    scroll = terminal.onScroll(() => {
      if (!updatingViewport) paint()
    })
    scan()
    presentResults(navigate)
  }
  const refresh = () => {
    if (!visible || !query || timer) return
    timer = setTimeout(() => {
      timer = undefined
      scan()
      presentResults(false)
    }, 120)
  }
  return {
    updateFromOutput(write: () => void) {
      if (!query) {
        write()
        return
      }
      const buffer = terminal.buffer.active.type
      const viewport = terminal.getViewportY()
      const history = viewport
        ? (terminal.wasmTerm?.getScrollbackLength() ?? 0)
        : 0
      let retained = true
      // The wrapper scrolls to the bottom during writes. Search only paints
      // after the final viewport and the matching rows are available together.
      updateViewport(() => {
        write()
        const outputBuffer = terminal.buffer.active.type
        retained = outputBuffer === buffer
        if (viewport && outputBuffer === 'normal') {
          const updatedHistory = terminal.wasmTerm?.getScrollbackLength() ?? 0
          const restored = viewport + updatedHistory - history
          terminal.scrollToLine(restored)
          retained =
            retained &&
            updatedHistory >= history &&
            terminal.getViewportY() === restored
        }
      })
      if (!retained) {
        matches = []
        current = -1
        if (layer.hasChildNodes()) layer.replaceChildren()
      }
      refresh()
    },
    setVisible(value: boolean) {
      if (visible === value) return
      visible = value
      if (visible) startPresentation(false)
      else stopPresentation()
    },
    watch(value: string, callback: (result: TerminalSearchResult) => void) {
      stopPresentation()
      const lease = {}
      owner = lease
      query = value
      listener = callback
      published = null
      matches = []
      startPresentation(true)
      return () => {
        if (owner !== lease) return
        owner = null
        listener = null
        query = ''
        matches = []
        stopPresentation()
      }
    },
    move(direction: 1 | -1) {
      if (!visible || !query) return
      clearTimeout(timer)
      timer = undefined
      scan()
      if (matches.length)
        current = (current + direction + matches.length) % matches.length
      presentResults(true)
    },
    refresh,
    dispose() {
      stopPresentation()
      listener = null
      owner = null
      query = ''
      matches = []
      layer.remove()
    },
  }
}
