const scoreClickEvent = 'pnds:performance-score-click'

export function reportPerformanceScoreClick(): void {
  window.dispatchEvent(new Event(scoreClickEvent))
}

export function onPerformanceScoreClick(listener: () => void): () => void {
  window.addEventListener(scoreClickEvent, listener)
  return () => window.removeEventListener(scoreClickEvent, listener)
}

/** Forward native score pointer transitions to the shell's edge hover zone. */
export function reportNativeSidebarEdge(edge: unknown): void {
  if (edge !== null && edge !== 'left' && edge !== 'right') return
  const leading =
    getComputedStyle(document.documentElement).direction === 'rtl'
      ? 'right'
      : 'left'
  const type = edge === leading ? 'mouseover' : 'mouseout'
  document
    .querySelector('[data-sidebar-hover-zone]')
    ?.dispatchEvent(new MouseEvent(type, { bubbles: true }))
}
