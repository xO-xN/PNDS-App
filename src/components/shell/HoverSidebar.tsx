import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { useClientParticipationStore } from '@/store/client-participation-store'
import { ParticipationSidebar } from './ClientParticipation'
import { HostNodeSetupSidebar } from './HostNodeSetup'
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Sidebar } from './Sidebar'
import { useSessionStore } from '@/store/session-store'
import { useKeyboardStore } from '@/store/keyboard-store'
import { selectSelectedPath, useProjectStore } from '@/store/project-store'
import { useCreationStore } from '@/store/creation-store'
import { useSettingsStore } from '@/store/settings-store'
import { useWindowStore } from '@/store/window-store'
import { cn } from '@/lib/utils'
import { syncNativeWindowControls } from '@/lib/native-window-controls'
import { onPerformanceScoreClick } from '@/lib/performance-sidebar-input'
import {
  clientSidebarRequested,
  useClientSidebarStore,
} from '@/store/client-sidebar-store'

/**
 * Hover-revealed floating sidebar (§10.1): a left-edge hover zone pops
 * the overlay sidebar in; mouse-leave slides it back out. Used in the
 * running monitor and the loading screen so the sidebar stays reachable
 * in fullscreen (keyed remounts by the host reset the pop state).
 *
 * v1.1.2 Cmd peek (spec issue #4): while a session runs, holding Cmd
 * reveals the sidebar regardless of the mouse and keeps it open until
 * Cmd is released — unless a dialog or settings popup is open, or the
 * pointer is still hovering, in which case it stays.
 */
export function HoverSidebar({
  held = false,
  onVisibilityChange,
}: {
  held?: boolean
  onVisibilityChange?: (visible: boolean) => void
}) {
  const role = usePerformanceRoleStore(state => state.role)
  const roleMenuHeld = usePerformanceRoleStore(
    state => state.roleMenuOpen || state.roleSwitchPending
  )
  const hostNamed = useSettingsStore(state => !!state.nodeNameSetting.trim())
  const clientPage = useClientParticipationStore(
    state => state.snapshot.pageUrl !== null
  )
  const clientSidebarChoice = useClientSidebarStore(state => state.choice)
  const clientSidebarHeld = useClientParticipationStore(state =>
    clientSidebarRequested(state.snapshot, clientSidebarChoice)
  )
  const panel = useRef<HTMLDivElement>(null)
  const dismissingClientFromScore = useRef(false)
  const [contentDismissed, setContentDismissed] = useState(false)
  const [hoverTarget, setHoverTarget] = useState<'edge' | 'panel' | null>(null)
  const [settingHold, setSettingHold] = useState(false)
  const [pointerActive, setPointerActive] = useState(false)
  const [navigationFocusWithin, setNavigationFocusWithin] = useState(false)
  const resetPointerHold = useEffectEvent(() => {
    setHoverTarget(null)
    setSettingHold(false)
    setPointerActive(false)
    setNavigationFocusWithin(false)
  })
  useEffect(() => {
    const offChoice = useClientSidebarStore.subscribe((next, previous) => {
      if (next.choice === previous.choice || next.choice?.pinned !== false)
        return
      resetPointerHold()
      if (
        !dismissingClientFromScore.current &&
        panel.current?.contains(document.activeElement)
      )
        document.getElementById('client-host-sidebar-button')?.focus()
    })
    const offScore = useClientParticipationStore.subscribe((next, previous) => {
      const { pageUrl } = next.snapshot
      if (pageUrl !== previous.snapshot.pageUrl) {
        setContentDismissed(false)
        if (pageUrl) resetPointerHold()
      }
    })
    const offSelection = useProjectStore.subscribe((next, previous) => {
      if (selectSelectedPath(next) !== selectSelectedPath(previous))
        setContentDismissed(false)
    })
    const offKeyboard = useKeyboardStore.subscribe((next, previous) => {
      if (
        (next.commandKeyPressed && !previous.commandKeyPressed) ||
        (next.projectSelectionRevealed && !previous.projectSelectionRevealed)
      )
        setContentDismissed(false)
    })
    return () => {
      offChoice()
      offScore()
      offSelection()
      offKeyboard()
    }
  }, [])
  useEffect(() => {
    // Gain and card drags may release outside this element, or be
    // canceled by the native window. Neither may strand a gesture hold.
    const releasePointer = (event: PointerEvent) => {
      setPointerActive(false)
      const rect = panel.current?.getBoundingClientRect()
      // A gesture released outside the sidebar also releases its hover hold.
      if (
        rect &&
        rect.width > 0 &&
        rect.height > 0 &&
        (event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom)
      )
        setHoverTarget(null)
    }
    const releaseWindow = () => {
      setPointerActive(false)
      setSettingHold(false)
      setNavigationFocusWithin(false)
    }
    const outsideNavigation = (event: Event) => {
      if (
        event.target instanceof Node &&
        !panel.current?.contains(event.target)
      )
        setNavigationFocusWithin(false)
    }
    window.addEventListener('pointerdown', outsideNavigation, true)
    window.addEventListener('pointerup', releasePointer, true)
    window.addEventListener('pointercancel', releasePointer, true)
    window.addEventListener('blur', releaseWindow)
    return () => {
      window.removeEventListener('pointerdown', outsideNavigation, true)
      window.removeEventListener('pointerup', releasePointer, true)
      window.removeEventListener('pointercancel', releasePointer, true)
      window.removeEventListener('blur', releaseWindow)
    }
  }, [])
  // While a settings popup is open (Radix portals live outside the sidebar
  // element), mouse-leave auto-hide must not dismiss the sidebar.
  const [popupOpen, setPopupOpen] = useState(false)
  // Same guard for sidebar dialogs (§8.3 switch confirm, folder delete).
  const [dialogOpen, setDialogOpen] = useState(false)
  const projectSelectionRevealed = useKeyboardStore(
    state => state.projectSelectionRevealed
  )
  const commandKeyPressed = useKeyboardStore(state => state.commandKeyPressed)
  const status = useSessionStore(state => state.sessionStatus)
  const sessionProjectPath = useSessionStore(state => state.sessionProjectPath)
  const selectedPath = useProjectStore(selectSelectedPath)
  const running = status === 'ready'
  const operationPending = useSessionStore(state => state.commandPending)
  const settingsOpen = useSettingsStore(state => state.settingsOpen)
  const fullscreen = useWindowStore(state => state.fullscreen)
  const windowDialogOpen = useWindowStore(
    state => state.confirmCloseOpen || state.quitConfirmOpen
  )
  // v1.1.2 T6: ⌘R reveals the sidebar straight into the inline edit, and
  // the edit must outlast the Cmd key / hover that summoned it (spec
  // issue #10: 编辑聚焦期间侧栏保持显现).
  const renaming = useProjectStore(state => state.renameTarget !== null)
  const modeConfirmation = useCreationStore(state => state.modePhase !== 'idle')

  useEffect(() => {
    return useSessionStore.subscribe((state, previous) => {
      if (state.commandPending || state.sessionStatus !== 'ready')
        setSettingHold(false)
      if (
        state.sessionStatus !== previous.sessionStatus ||
        state.runId !== previous.runId ||
        state.sessionProjectPath !== previous.sessionProjectPath
      )
        setContentDismissed(false)
    })
  }, [])

  useEffect(
    () =>
      useWindowStore.subscribe((next, previous) => {
        if (next.fullscreen !== previous.fullscreen) {
          useKeyboardStore.getState().setProjectSelectionRevealed(false)
          setHoverTarget(null)
          setSettingHold(false)
          setPointerActive(false)
        }
      }),
    []
  )

  const clientFocus = role === 'client' && clientPage
  const peeking = commandKeyPressed && (running || clientPage)
  const sidebarVisible =
    (!contentDismissed &&
      ((status === 'idle' && !clientPage) || status === 'error')) ||
    (role === 'client' && clientSidebarHeld) ||
    held ||
    popupOpen ||
    dialogOpen ||
    operationPending ||
    settingsOpen ||
    windowDialogOpen ||
    renaming ||
    modeConfirmation ||
    roleMenuHeld ||
    (!contentDismissed &&
      ((role === 'host' && selectedPath !== sessionProjectPath) ||
        hoverTarget !== null ||
        settingHold ||
        pointerActive ||
        navigationFocusWithin ||
        peeking ||
        projectSelectionRevealed))

  useLayoutEffect(
    () => onVisibilityChange?.(sidebarVisible),
    [onVisibilityChange, sidebarVisible]
  )
  const dismissFromScore = useEffectEvent(() => {
    const hostRunning = role === 'host' && hostNamed && running
    if (!sidebarVisible || !(clientFocus || hostRunning)) return
    setContentDismissed(true)
    resetPointerHold()
    if (clientFocus && clientSidebarHeld) {
      dismissingClientFromScore.current = true
      try {
        useClientSidebarStore.getState().setOpen(false)
      } finally {
        dismissingClientFromScore.current = false
      }
    }
  })

  useEffect(() => {
    const offScoreClick = onPerformanceScoreClick(() => dismissFromScore())
    const onContentClick = (event: MouseEvent) => {
      if (
        event.button === 0 &&
        event.detail > 0 &&
        event.target instanceof Element &&
        event.target.closest('[data-performance-content]')
      )
        dismissFromScore()
    }
    window.addEventListener('click', onContentClick, true)
    return () => {
      offScoreClick()
      window.removeEventListener('click', onContentClick, true)
    }
  }, [])

  useLayoutEffect(() => {
    useClientSidebarStore
      .getState()
      .setVisible(role === 'client' && clientPage && sidebarVisible)
  }, [clientPage, role, sidebarVisible])
  useLayoutEffect(
    () => () => useClientSidebarStore.getState().setVisible(false),
    []
  )

  useLayoutEffect(() => {
    let frame = 0
    const started = performance.now()
    const reduced = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches
    const update = () => {
      const element = panel.current
      if (!element || useCreationStore.getState().active) return
      const rect = element.getBoundingClientRect()
      const opacity = Number.parseFloat(getComputedStyle(element).opacity)
      const alpha = Number.isFinite(opacity) ? opacity : sidebarVisible ? 1 : 0
      void syncNativeWindowControls(
        sidebarVisible || alpha > 0,
        Math.max(-20, Math.min(20, rect.left - 12)),
        alpha
      )
      if (!reduced && performance.now() - started < 240)
        frame = requestAnimationFrame(update)
    }
    update()
    return () => {
      cancelAnimationFrame(frame)
      if (!useCreationStore.getState().active)
        void syncNativeWindowControls(true)
    }
  }, [sidebarVisible, fullscreen])

  return (
    <>
      {/* Left-edge hover zone that pops the sidebar in. Full height with
          a little overhang beyond the top/bottom edges, and a wider strip
          than before, so the whole left edge triggers it. */}
      <div
        data-testid="sidebar-hover-zone"
        data-sidebar-hover-zone=""
        className="absolute -top-2 -bottom-2 start-0 z-40 w-3.5"
        onMouseEnter={() => {
          setContentDismissed(false)
          setHoverTarget(target => target ?? 'edge')
        }}
        onMouseLeave={() =>
          setHoverTarget(target => (target === 'edge' ? null : target))
        }
      />

      {/* Floating sidebar: always mounted so the slide/fade animates both
          ways. The host keys it by fullscreen so a popped-out sidebar is
          dropped instantly on toggle (fresh instance starts collapsed). */}
      <div
        ref={panel}
        id="performance-sidebar"
        data-testid="sidebar-popover"
        data-sidebar-motion=""
        inert={!sidebarVisible}
        onPointerDownCapture={() => setPointerActive(true)}
        onFocusCapture={event => {
          setNavigationFocusWithin(
            event.currentTarget.contains(event.target) &&
              (clientFocus || !!event.target.closest('[role="tablist"]'))
          )
        }}
        onBlurCapture={event => {
          setNavigationFocusWithin(
            event.relatedTarget instanceof Element &&
              event.currentTarget.contains(event.relatedTarget) &&
              (clientFocus || !!event.relatedTarget.closest('[role="tablist"]'))
          )
        }}
        onKeyDown={event => {
          if (
            !clientFocus ||
            event.key !== 'Escape' ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            !event.currentTarget.contains(event.target as Node) ||
            (event.target as Element).closest('[data-armed="true"]') ||
            roleMenuHeld ||
            held ||
            settingsOpen ||
            windowDialogOpen
          )
            return
          event.preventDefault()
          useClientSidebarStore.getState().setOpen(false)
        }}
        className={cn(
          'desktop-sidebar-overlay absolute start-3 top-3 z-50 transition-all duration-200 ease-out motion-reduce:transition-none',
          sidebarVisible
            ? 'translate-x-0 opacity-100'
            : 'pointer-events-none -translate-x-5 opacity-0 rtl:translate-x-5'
        )}
        // The ⌘-peek promise in the module doc: releasing ⌘ keeps the
        // sidebar while the pointer is inside it. The hover strip only
        // covers the left edge, so an entry straight into the popover
        // (the ⌘-summoned case) must also record panel hover — otherwise
        // releasing ⌘ retracts the sidebar under the pointer.
        onMouseEnter={event => {
          // React portals bubble through this tree, but their options
          // are physically outside the sidebar and must not latch hover.
          if (event.currentTarget.contains(event.target as Node))
            setHoverTarget('panel')
        }}
        // Pointer location is independent of portal/operation holds. A
        // hold ending must hide the panel if the pointer already left.
        onMouseLeave={() => {
          setHoverTarget(null)
          setSettingHold(false)
        }}
      >
        {role !== 'host' ? (
          <ParticipationSidebar />
        ) : !hostNamed && status === 'idle' ? (
          <HostNodeSetupSidebar />
        ) : (
          <Sidebar
            variant="overlay"
            visible={sidebarVisible}
            onFolderSwipe={() => setHoverTarget('panel')}
            onPopupOpenChange={setPopupOpen}
            onSettingCommitted={() => setSettingHold(true)}
            onDialogOpenChange={setDialogOpen}
          />
        )}
      </div>
    </>
  )
}
