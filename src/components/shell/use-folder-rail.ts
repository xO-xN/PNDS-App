// Horizontal geometry is measured from rendered names, including RTL and wrapping.
import { useLayoutEffect, useEffectEvent, useRef, type RefObject } from 'react'

function centerX(element: Element) {
  const rect = element.getBoundingClientRect()
  return rect.left + rect.width / 2
}

function nearestButton(items: HTMLButtonElement[], x: number) {
  return items.reduce((a, b) =>
    Math.abs(centerX(a) - x) < Math.abs(centerX(b) - x) ? a : b
  )
}

/** A looping rail may show a neighboring copy of the selected tab. */
export function selectedFolderButton(rail: HTMLElement, nearest = false) {
  const selector = 'button[aria-selected="true"]'
  if (nearest && rail.clientWidth) {
    const matches = Array.from(
      rail.querySelectorAll<HTMLButtonElement>(selector)
    )
    if (matches.length) return nearestButton(matches, centerX(rail))
  }
  return rail.querySelector<HTMLButtonElement>(selector + ':not([aria-hidden])')
}

export function useFolderRail(
  ref: RefObject<HTMLDivElement | null>,
  open: boolean,
  selectedId: string,
  select: (id: string) => void,
  draggingProject: boolean
) {
  const suppressClick = useRef(false)
  const requestedButton = useRef<HTMLButtonElement | null>(null)
  const syncSelection = useEffectEvent(select)
  const centerSelection = useRef<((smooth: boolean) => void) | null>(null)

  useLayoutEffect(() => {
    const rail = ref.current
    if (!open || !rail) return
    const originals = () =>
      Array.from(
        rail.querySelectorAll<HTMLButtonElement>('button:not([aria-hidden])')
      )
    const buttons = () =>
      Array.from(rail.querySelectorAll<HTMLButtonElement>('button'))
    const distance = (item: HTMLElement) => centerX(item) - centerX(rail)
    const closest = (items: HTMLButtonElement[], travel = 0) =>
      nearestButton(items, centerX(rail) + travel)
    let cycleWidth = 0
    let cycleStart = 0
    // Keep a continuous gesture in the middle copy so the DOM ends never stop it.
    const wrapOffset = (left: number) => {
      if (!cycleWidth) return left
      const direction = rail.dir === 'rtl' ? -1 : 1
      const offset = (left - cycleStart) * direction
      return (
        cycleStart +
        direction * (((offset % cycleWidth) + cycleWidth) % cycleWidth)
      )
    }
    const center = (item: HTMLElement, smooth = false) => {
      if (!rail.clientWidth) return
      const left = distance(item)
      // Scroll offsets can be rounded even when label widths are fractional.
      if (Math.abs(left) < 1) return
      const animated =
        smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const start = smooth ? wrapOffset(rail.scrollLeft) : rail.scrollLeft
      if (animated && Math.abs(start - rail.scrollLeft) >= 1)
        rail.scrollLeft = Math.round(start)
      rail.scrollTo({
        left: Math.round(start + left),
        behavior: animated ? 'smooth' : 'instant',
      })
    }
    let manual = false
    let timer: ReturnType<typeof setTimeout>
    let pointer: {
      id: number
      x: number
      left: number
      last: number
      time: number
      speed: number
    } | null = null
    const updateDepth = () => {
      const half = rail.clientWidth / 2
      const view = rail.getBoundingClientRect()
      // Only visible labels need a new mask origin. Batch reads before style writes.
      const origins = []
      for (const button of buttons()) {
        const box = button.getBoundingClientRect()
        if (box.right >= view.left && box.left <= view.right)
          origins.push({
            button,
            x:
              view.left +
              half -
              box.left -
              button.clientLeft -
              (button.firstElementChild as HTMLElement).offsetLeft,
          })
      }
      for (const { button, x } of origins)
        button.style.setProperty('--focus-x', x + 'px')
    }
    const settle = () => {
      if (pointer || !rail.clientWidth) return
      if (manual) {
        manual = false
        const id = closest(buttons()).dataset.folderId
        if (!id) return
        syncSelection(id)
        const canonical = buttons().find(
          b => b.dataset.folderId === id && !b.hasAttribute('aria-hidden')
        )
        if (canonical) center(canonical)
      } else {
        const b = selectedFolderButton(rail)
        if (b) center(b)
      }
      updateDepth()
    }
    const scrolled = () => {
      updateDepth()
      clearTimeout(timer)
      if (!draggingProject) timer = setTimeout(settle, 160)
    }
    const wheel = (event: WheelEvent) => {
      const delta = event.deltaX || (event.shiftKey ? event.deltaY : 0)
      if (
        !delta ||
        event.ctrlKey ||
        pointer ||
        (!event.shiftKey && Math.abs(delta) < Math.abs(event.deltaY))
      )
        return
      manual = true
      if (!event.cancelable) return
      event.preventDefault()
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? rail.clientWidth
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE
            ? Number.parseFloat(getComputedStyle(rail).lineHeight) ||
              rail.clientHeight
            : 1
      rail.scrollLeft = wrapOffset(rail.scrollLeft + delta * unit)
      scrolled()
    }
    const down = (e: PointerEvent) => {
      if (draggingProject || e.button !== 0 || e.isPrimary === false) return
      clearTimeout(timer)
      suppressClick.current = false
      pointer = {
        id: e.pointerId,
        x: e.clientX,
        left: rail.scrollLeft,
        last: e.clientX,
        time: e.timeStamp,
        speed: 0,
      }
    }
    // A held card can reach folders beyond either edge without changing the source list.
    let edgeFrame = 0
    let edgeSpeed = 0
    let lastFrameTime = 0
    const scrollEdge = (now: number) => {
      const elapsed = Math.min(now - lastFrameTime, 32)
      lastFrameTime = now
      rail.scrollLeft = wrapOffset(rail.scrollLeft + edgeSpeed * elapsed)
      edgeFrame = requestAnimationFrame(scrollEdge)
    }
    const move = (e: PointerEvent) => {
      if (draggingProject) {
        const rect = rail.getBoundingClientRect()
        const x = e.clientX - rect.left
        const band = Math.min(30, rect.width / 4)
        edgeSpeed = 0
        if (
          band &&
          x >= 0 &&
          x <= rect.width &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          if (x < band) edgeSpeed = -0.3 * (1 - x / band)
          else if (x > rect.width - band)
            edgeSpeed = 0.3 * (1 - (rect.width - x) / band)
        }
        if (edgeSpeed && !edgeFrame) {
          lastFrameTime = performance.now()
          edgeFrame = requestAnimationFrame(scrollEdge)
        } else if (!edgeSpeed) {
          cancelAnimationFrame(edgeFrame)
          edgeFrame = 0
        }
        return
      }
      if (!pointer || pointer.id !== e.pointerId) return
      const delta = pointer.x - e.clientX
      if (!suppressClick.current && Math.abs(delta) < 5) return
      if (!suppressClick.current && e.isTrusted)
        rail.setPointerCapture(e.pointerId)
      suppressClick.current = true
      manual = true
      rail.dataset.dragging = ''
      const dt = Math.max(1, e.timeStamp - pointer.time)
      pointer.speed = Math.min(3, Math.max(-3, (pointer.last - e.clientX) / dt))
      pointer.last = e.clientX
      pointer.time = e.timeStamp
      rail.scrollLeft = wrapOffset(pointer.left + delta)
    }
    const up = (e?: PointerEvent) => {
      if (!pointer || (e && e.pointerId !== pointer.id)) return
      const gesture = pointer
      pointer = null
      if (!suppressClick.current) return
      if (rail.hasPointerCapture?.(gesture.id))
        rail.releasePointerCapture(gesture.id)
      delete rail.dataset.dragging
      const coast =
        e?.type === 'pointerup' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? gesture.speed * 150 * Math.exp(-(e.timeStamp - gesture.time) / 48)
          : 0
      const target = closest(buttons(), cycleWidth ? coast % cycleWidth : coast)
      manual = false
      if (target.getAttribute('aria-selected') === 'true') center(target, true)
      else if (target.dataset.folderId) {
        requestedButton.current = target
        syncSelection(target.dataset.folderId)
      }
      scrolled()
    }
    const blur = () => up()
    centerSelection.current = smooth => {
      manual = false
      const requested = requestedButton.current
      requestedButton.current = null
      const target =
        smooth &&
        requested?.isConnected &&
        requested.getAttribute('aria-selected') === 'true'
          ? requested
          : selectedFolderButton(rail, smooth)
      if (target) center(target, smooth)
      updateDepth()
    }
    const layout = () => {
      if (pointer) return
      const items = originals()
      cycleWidth = items.reduce(
        (total, button) => total + button.getBoundingClientRect().width,
        0
      )
      if (items[0]) cycleStart = rail.scrollLeft + distance(items[0])
      centerSelection.current?.(false)
    }
    layout()
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(layout)
    resize?.observe(rail)
    const changes = new MutationObserver(layout)
    changes.observe(rail, {
      childList: true,
      characterData: true,
      subtree: true,
    })
    rail.addEventListener('scroll', scrolled)
    rail.addEventListener('wheel', wheel, { passive: false })
    rail.addEventListener('pointerdown', down)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    window.addEventListener('blur', blur)
    return () => {
      clearTimeout(timer)
      cancelAnimationFrame(edgeFrame)
      resize?.disconnect()
      changes.disconnect()
      suppressClick.current = false
      requestedButton.current = null
      centerSelection.current = null
      rail.removeEventListener('scroll', scrolled)
      rail.removeEventListener('wheel', wheel)
      rail.removeEventListener('pointerdown', down)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      window.removeEventListener('blur', blur)
    }
  }, [open, ref, draggingProject])
  useLayoutEffect(() => {
    centerSelection.current?.(true)
  }, [selectedId])
  function consumeDragClick() {
    const dragged = suppressClick.current
    suppressClick.current = false
    return dragged
  }
  function selectButton(button: HTMLButtonElement) {
    const id = button.dataset.folderId
    if (id) {
      requestedButton.current = button
      select(id)
    }
  }
  return { consumeDragClick, selectButton }
}
