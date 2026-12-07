import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  ArrowLeft,
  ArrowRight,
  FolderPlus,
  Folder,
  Wrench,
  Package,
  Trash2,
} from 'lucide-react'
import i18n from '@/i18n/config'
import {
  isProtectedFolder,
  visibleProjectCards,
  UTILITIES_FOLDER_ID,
  useProjectStore,
} from '@/store/project-store'
import { isSessionLive, useSessionStore } from '@/store/session-store'
import { notifications } from '@/lib/notifications'
import { setActiveFolderView } from '@/lib/project-select'
import { exportSetlistFolder } from '@/lib/setlist-export'
import { folderDisplayName } from '@/lib/display-names'
import type { CardDragController } from '@/hooks/use-card-drag'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { InlineNameInput } from './InlineNameInput'
import type { DragSource } from './sidebar-drag-adapter'
import { startFolderRename } from '@/lib/project-rename'
import { selectedFolderButton, useFolderRail } from './use-folder-rail'
import './folder-stepper.css'

export interface FolderSwitchProps {
  projectIndex: Parameters<typeof visibleProjectCards>[0]
  dragController: CardDragController<DragSource>
  onPopupOpenChange?: (open: boolean) => void
  onDialogOpenChange?: (open: boolean) => void
  visible: boolean
  headingId: string
  panelId?: string
}

const HOME = '__home__'
/** Manual folder tabs share the existing browse, management and drag boundaries. */
export function FolderSwitch({
  projectIndex,
  dragController,
  onPopupOpenChange,
  onDialogOpenChange,
  panelId,
  headingId,
  visible,
}: FolderSwitchProps) {
  const { t } = useTranslation()
  const rtl = i18n.dir(i18n.language) === 'rtl'
  const folderActionsId = useId()
  const folderOrderId = useId()
  const folderRemovalId = useId()
  const { projectFolders } = projectIndex
  const activeFolderId = useProjectStore(state => state.activeFolderId)
  const sessionProjectPath = useSessionStore(state => state.sessionProjectPath)
  const sessionLive = isSessionLive(
    useSessionStore(state => state.sessionStatus)
  )
  const userFolders = projectFolders.filter(
    folder => !isProtectedFolder(folder.id)
  )
  const tabs = [
    {
      id: HOME,
      label: t('sidebar.unfiled'),
      count: visibleProjectCards(projectIndex, null).length,
      inUse: false,
    },
    ...userFolders.map(folder => ({
      id: folder.id,
      label: folderDisplayName(folder),
      count: visibleProjectCards(projectIndex, folder.id).length,
      inUse:
        sessionLive &&
        sessionProjectPath !== null &&
        folder.projectPaths.includes(sessionProjectPath),
    })),
    {
      id: UTILITIES_FOLDER_ID,
      label: t('sidebar.utilitiesFolder'),
      count: visibleProjectCards(projectIndex, UTILITIES_FOLDER_ID).length,
      inUse:
        sessionLive &&
        sessionProjectPath !== null &&
        !!projectFolders
          .find(folder => folder.id === UTILITIES_FOLDER_ID)
          ?.projectPaths.includes(sessionProjectPath),
    },
  ]
  const selectedId = tabs.some(tab => tab.id === activeFolderId)
    ? (activeFolderId as string)
    : HOME
  const tabRefs = useRef(new Map<string, HTMLButtonElement>())
  const previousSelected = useRef(selectedId)
  const lastFocusedTab = useRef<HTMLButtonElement | null>(null)
  const menuTrigger = useRef<HTMLButtonElement | null>(null)
  const menuInteractedOutside = useRef(false)
  const [expanded, setExpanded] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const railId = useId()
  const currentName =
    tabs.find(tab => tab.id === selectedId)?.label ?? t('sidebar.unfiled')
  const rename = useProjectStore(state => state.renameTarget)
  const renaming = rename?.kind === 'folder' && rename.id === selectedId
  const editable = userFolders.some(f => f.id === selectedId)
  const descriptionId = useId()
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null)
  const [pendingDeleteFolderId, setPendingDeleteFolderId] = useState<
    string | null
  >(null)
  const pendingDeleteFolder = projectFolders.find(
    folder => folder.id === pendingDeleteFolderId
  )
  const [menuFolderId, setMenuFolderId] = useState<string | null>(null)
  const menuFolder = projectFolders.find(folder => folder.id === menuFolderId)
  const menuFolderProtected =
    menuFolder !== undefined && isProtectedFolder(menuFolder.id)
  const menuFolderIndex = userFolders.findIndex(
    folder => folder.id === menuFolderId
  )
  const editFolder = projectFolders.find(
    folder => folder.id === editingFolderId
  )
  const pendingMenuActionRef = useRef<(() => void) | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const draggingProject = dragController.drag !== null
  const browsing =
    (expanded || draggingProject) && visible && !renaming && !editFolder
  const drop = dragController.dropTarget
  const dropId =
    drop?.kind === 'folder'
      ? projectFolders[drop.index]?.id
      : drop?.kind === 'breadcrumb'
        ? HOME
        : undefined
  const focusOnOpen = useRef(false)
  const railRef = useRef<HTMLDivElement>(null)
  const { consumeDragClick, selectButton } = useFolderRail(
    railRef,
    browsing,
    selectedId,
    selectFolder,
    draggingProject
  )
  const repeats = Math.max(1, Math.ceil(6 / tabs.length))
  const nameOrigin = useRef<number | null>(null)
  const rememberPosition = (label: Element | null | undefined) => {
    const rect = label?.getBoundingClientRect()
    nameOrigin.current = rect ? rect.left + rect.width / 2 : null
  }
  const openBrowser = (focus = true) => {
    focusOnOpen.current = focus || trigger.current === document.activeElement
    rememberPosition(trigger.current?.querySelector('bdi'))
    setExpanded(true)
  }
  useLayoutEffect(() => {
    if (browsing && focusOnOpen.current)
      tabRefs.current.get(selectedId)?.focus({ preventScroll: true })
    focusOnOpen.current = false
    const from = nameOrigin.current
    nameOrigin.current = null
    if (
      from === null ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    )
      return
    const label = browsing
      ? tabRefs.current.get(selectedId)?.querySelector('.folder-label')
      : trigger.current?.querySelector('bdi')
    if (!label?.animate) return
    const rect = label.getBoundingClientRect()
    const dx = from - rect.left - rect.width / 2
    label.animate(
      [{ transform: `translateX(${dx}px)` }, { transform: 'none' }],
      {
        duration: 240,
        easing: 'cubic-bezier(.22,.75,.28,1)',
      }
    )
  }, [browsing, selectedId])
  const closeBrowser = (focusHeading: boolean) => {
    clearTimeout(openTimer.current)
    const rail = railRef.current
    if (rail)
      rememberPosition(
        selectedFolderButton(rail, true)?.querySelector('.folder-label')
      )
    setExpanded(false)
    if (focusHeading)
      requestAnimationFrame(() =>
        trigger.current?.focus({ preventScroll: true })
      )
  }
  const closeFromOutside = useEffectEvent(() => closeBrowser(false))
  useEffect(() => {
    if (!expanded) return
    const outside = (event: Event) => {
      if (
        event.target instanceof Element &&
        !root.current?.contains(event.target) &&
        !event.target.closest(
          '[role="menu"],[role="alertdialog"],[data-radix-popper-content-wrapper]'
        )
      )
        closeFromOutside()
    }
    window.addEventListener('blur', closeFromOutside)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      window.removeEventListener('blur', closeFromOutside)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [expanded])
  if (expanded && !visible) setExpanded(false)
  useEffect(() => () => clearTimeout(openTimer.current), [visible, selectedId])
  const finishRename = (raw?: string) => {
    const store = useProjectStore.getState()
    if (
      store.renameTarget?.kind !== 'folder' ||
      store.renameTarget.id !== selectedId
    )
      return
    store.setRenameTarget(null)
    const name = raw?.trim()
    if (name && !store.renameFolder(selectedId, name))
      notifications.warning(i18n.t('sidebar.folderNameTaken', { name }))
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) trigger.current?.focus()
    })
  }
  useEffect(() => {
    onPopupOpenChange?.(menuOpen)
  }, [menuOpen, onPopupOpenChange])
  useEffect(() => {
    onDialogOpenChange?.(pendingDeleteFolderId !== null)
  }, [pendingDeleteFolderId, onDialogOpenChange])
  useLayoutEffect(() => {
    const previous = previousSelected.current
    previousSelected.current = selectedId
    if (previous !== selectedId)
      for (const [id, tab] of tabRefs.current) {
        if (id === selectedId) tab.setAttribute('data-liquid', 'enter')
        else if (id === previous) tab.setAttribute('data-liquid', 'exit')
        else tab.removeAttribute('data-liquid')
      }
    const selected = tabRefs.current.get(selectedId)
    const hasTabFocus = [...tabRefs.current.values()].some(
      tab => tab === document.activeElement
    )
    if (
      (previous !== selectedId && hasTabFocus) ||
      (lastFocusedTab.current &&
        !lastFocusedTab.current.isConnected &&
        document.activeElement === document.body)
    )
      selected?.focus({ preventScroll: true })
  }, [selectedId, editingFolderId, projectFolders])

  const handleNewFolder = () => {
    const id = useProjectStore
      .getState()
      .createFolder(t('sidebar.folderDefaultName'))
    setEditingFolderId(id)
    useProjectStore.getState().setRenameTarget({ kind: 'folder', id })
  }
  const commitFolderName = (rawName: string) => {
    if (!editingFolderId) return
    const name = rawName.trim()
    const store = useProjectStore.getState()
    if (name && !store.renameFolder(editingFolderId, name))
      notifications.warning(i18n.t('sidebar.folderNameTaken', { name }))
    setActiveFolderView(editingFolderId)
    setEditingFolderId(null)
    store.setRenameTarget(null)
  }
  const cancelFolderName = () => {
    const store = useProjectStore.getState()
    store.setRenameTarget(null)
    if (editingFolderId !== null && editFolder?.projectPaths.length === 0)
      store.deleteFolder(editingFolderId)
    setEditingFolderId(null)
  }
  const confirmDeleteFolder = () => {
    if (pendingDeleteFolderId !== null)
      useProjectStore.getState().deleteFolder(pendingDeleteFolderId)
    setPendingDeleteFolderId(null)
  }
  const moveFolder = (direction: -1 | 1) => {
    if (!menuFolder || menuFolderProtected) return
    const store = useProjectStore.getState()
    const ids = store.projectFolders.map(folder => folder.id)
    const from = ids.indexOf(menuFolder.id)
    const target = ids[from + direction]
    if (!target || isProtectedFolder(target)) return
    ids[from] = target
    ids[from + direction] = menuFolder.id
    store.applyFolderReorder(ids)
  }
  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open)
    if (open) menuInteractedOutside.current = false
    if (!open) setMenuFolderId(null)
  }
  const handleMenuCloseAutoFocus = (event: Event) => {
    const action = pendingMenuActionRef.current
    pendingMenuActionRef.current = null
    if (action) {
      event.preventDefault()
      action()
    } else if (!menuInteractedOutside.current) {
      event.preventDefault()
      const target = menuTrigger.current?.isConnected
        ? menuTrigger.current
        : tabRefs.current.get(selectedId)
      target?.focus({ preventScroll: true })
    }
  }
  function selectFolder(id: string) {
    const target = id === HOME ? null : id
    if (useProjectStore.getState().activeFolderId === target) return
    setActiveFolderView(target)
  }
  const rememberMenuTarget = (target: EventTarget) => {
    const tab =
      target instanceof Element
        ? target.closest<HTMLButtonElement>('[data-folder-id]')
        : null
    clearTimeout(openTimer.current)
    menuTrigger.current =
      tabRefs.current.get(tab?.dataset.folderId ?? selectedId) ??
      trigger.current
    const id = menuTrigger.current?.dataset.folderId ?? selectedId
    setMenuFolderId(id === HOME ? null : id)
  }
  const keyboardMenu = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey))
      return
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    event.currentTarget.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + rect.width / 2,
        clientY: rect.bottom,
      })
    )
  }
  return (
    <div ref={root} data-testid="folder-switch" className="folder-switch">
      <ContextMenu
        dir={i18n.dir(i18n.language)}
        onOpenChange={handleMenuOpenChange}
      >
        <ContextMenuTrigger asChild>
          <div
            className="folder-stepper-viewport"
            onPointerEnter={event => {
              if (
                event.pointerType === 'mouse' &&
                !browsing &&
                !menuOpen &&
                !pendingDeleteFolder &&
                visible &&
                trigger.current
              )
                openBrowser(false)
            }}
            onContextMenuCapture={event => rememberMenuTarget(event.target)}
            onPointerDownCapture={event => {
              if (event.pointerType !== 'mouse' || event.button === 2)
                rememberMenuTarget(event.target)
            }}
          >
            <h2
              id={headingId}
              className={
                browsing ? 'sr-only' : 'performance-sidebar-project-heading'
              }
              aria-label={currentName}
            >
              {editFolder || renaming ? (
                <InlineNameInput
                  key={editFolder?.id ?? selectedId}
                  testId="folder-name-input"
                  value={editFolder?.name ?? currentName}
                  className="performance-folder-name pnds-focus-ring h-8 w-full rounded-lg border border-(--pnds-input) bg-(--pnds-pill) px-2 text-start text-[13px]"
                  onCommit={editFolder ? commitFolderName : finishRename}
                  onCancel={
                    editFolder ? cancelFolderName : () => finishRename()
                  }
                />
              ) : !browsing ? (
                <button
                  ref={trigger}
                  type="button"
                  data-folder-browser-trigger=""
                  className="folder-browser-trigger pnds-focus-ring"
                  aria-expanded={false}
                  aria-controls={railId}
                  title={[
                    t('sidebar.browseFolders'),
                    editable && t('sidebar.folderRenameHint'),
                    t('sidebar.folderSwitchManageHint'),
                  ]
                    .filter(Boolean)
                    .join('\n')}
                  onClick={e => {
                    clearTimeout(openTimer.current)
                    if (editable && e.detail > 0) {
                      if (e.detail === 1)
                        openTimer.current = setTimeout(openBrowser, 280)
                    } else openBrowser()
                  }}
                  onBlur={() => clearTimeout(openTimer.current)}
                  onDoubleClick={() => {
                    clearTimeout(openTimer.current)
                    if (editable) startFolderRename(selectedId)
                  }}
                  onKeyDown={e => {
                    if (e.metaKey || e.ctrlKey || e.altKey) return
                    keyboardMenu(e)
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                      e.preventDefault()
                      e.stopPropagation()
                      openBrowser()
                    }
                    if (['F2', 'Enter', ' '].includes(e.key) && editable) {
                      e.preventDefault()
                      startFolderRename(selectedId)
                    }
                  }}
                >
                  {selectedId === UTILITIES_FOLDER_ID ? (
                    <Wrench size={14} aria-hidden="true" />
                  ) : (
                    <Folder size={14} aria-hidden="true" />
                  )}
                  <bdi>{currentName}</bdi>
                </button>
              ) : (
                currentName
              )}
            </h2>
            {browsing && (
              <div
                ref={railRef}
                role="tablist"
                data-folder-drop-choices={draggingProject ? '' : undefined}
                data-native-overlay={draggingProject ? '' : undefined}
                id={railId}
                aria-label={t('sidebar.performanceFolder')}
                aria-orientation="horizontal"
                className="folder-stepper"
                dir={i18n.dir(i18n.language)}
                onKeyDown={e => {
                  if (draggingProject || e.metaKey || e.ctrlKey || e.altKey)
                    return
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    closeBrowser(true)
                    return
                  }
                  if (
                    ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)
                  ) {
                    e.preventDefault()
                    e.stopPropagation()
                    if (e.key === 'Home' || e.key === 'End') {
                      selectFolder(
                        e.key === 'Home' ? HOME : UTILITIES_FOLDER_ID
                      )
                    } else {
                      const current = selectedFolderButton(
                        e.currentTarget,
                        true
                      )
                      const neighbor =
                        (e.key === 'ArrowRight') !== rtl
                          ? current?.nextElementSibling
                          : current?.previousElementSibling
                      if (neighbor instanceof HTMLButtonElement)
                        selectButton(neighbor)
                    }
                  } else if (
                    ['Enter', ' ', 'ArrowUp', 'ArrowDown'].includes(e.key)
                  ) {
                    e.stopPropagation()
                    if (e.key.startsWith('Arrow')) e.preventDefault()
                  }
                }}
                onClickCapture={e => {
                  if (e.detail !== 0 && consumeDragClick()) {
                    e.preventDefault()
                    e.stopPropagation()
                  }
                }}
              >
                {Array.from({ length: 2 * repeats + 1 }, (_, copy) =>
                  tabs.map(tab => {
                    const original = copy === repeats
                    return (
                      <button
                        key={copy + '-' + tab.id}
                        ref={
                          original
                            ? node => {
                                if (node) tabRefs.current.set(tab.id, node)
                                else tabRefs.current.delete(tab.id)
                              }
                            : undefined
                        }
                        type="button"
                        role="tab"
                        className="folder-step"
                        data-folder-id={tab.id}
                        data-folder-drop-id={
                          draggingProject &&
                          tab.id !== HOME &&
                          tab.id !== UTILITIES_FOLDER_ID &&
                          tab.id !== selectedId
                            ? tab.id
                            : undefined
                        }
                        data-unfiled-drop={
                          draggingProject &&
                          tab.id === HOME &&
                          tab.id !== selectedId
                            ? ''
                            : undefined
                        }
                        data-drop-active={
                          draggingProject && dropId === tab.id
                            ? 'true'
                            : undefined
                        }
                        aria-hidden={!original || undefined}
                        aria-label={tab.label}
                        title={[
                          tab.label,
                          ...(tab.inUse ? [t('sidebar.folderInUse')] : []),
                          t('sidebar.folderSwitchManageHint'),
                        ].join('\n')}
                        aria-selected={tab.id === selectedId}
                        aria-controls={panelId}
                        aria-describedby={
                          original ? descriptionId + '-' + tab.id : undefined
                        }
                        tabIndex={original && tab.id === selectedId ? 0 : -1}
                        onMouseDown={e => {
                          if (!original) e.preventDefault()
                        }}
                        onKeyDown={keyboardMenu}
                        onClick={event => {
                          if (draggingProject) return
                          clearTimeout(openTimer.current)
                          if (tab.id !== selectedId)
                            selectButton(event.currentTarget)
                          else if (editable && event.detail > 0) {
                            if (event.detail === 1)
                              openTimer.current = setTimeout(
                                () => closeBrowser(true),
                                280
                              )
                          } else closeBrowser(true)
                        }}
                        onDoubleClick={() => {
                          if (
                            !draggingProject &&
                            tab.id === selectedId &&
                            editable
                          ) {
                            clearTimeout(openTimer.current)
                            setExpanded(false)
                            startFolderRename(tab.id)
                          }
                        }}
                        onFocus={e => {
                          lastFocusedTab.current = e.currentTarget
                        }}
                      >
                        <span
                          className="folder-label"
                          aria-hidden="true"
                          data-name={tab.label}
                        >
                          <bdi>{tab.label}</bdi>
                        </span>
                        <span className="folder-card-count" aria-hidden="true">
                          {tab.count}
                        </span>
                        {original && (
                          <span
                            id={descriptionId + '-' + tab.id}
                            className="sr-only"
                          >
                            {t('sidebar.folderCardCount', { count: tab.count })}
                            {tab.inUse && (
                              <span data-testid="folder-in-use-dot">
                                {' '}
                                {t('sidebar.folderInUse')}
                              </span>
                            )}
                          </span>
                        )}
                      </button>
                    )
                  })
                )}
              </div>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent
          className="pnds-action-menu performance-surface-popover"
          data-testid="folder-context-menu"
          sticky="always"
          collisionPadding={8}
          onCloseAutoFocus={handleMenuCloseAutoFocus}
          onInteractOutside={() => {
            menuInteractedOutside.current = true
          }}
        >
          <ContextMenuGroup aria-labelledby={folderActionsId}>
            <ContextMenuLabel id={folderActionsId}>
              {t('sidebar.menu.folderActions')}
            </ContextMenuLabel>
            <ContextMenuItem
              data-testid="menu-new-folder"
              icon={<FolderPlus />}
              description={t('sidebar.menu.newFolderDescription')}
              onSelect={() => {
                pendingMenuActionRef.current = handleNewFolder
              }}
            >
              {t('sidebar.newFolder')}
            </ContextMenuItem>
            {menuFolder && (
              <>
                {/* v1.4.0 (#59): setlist export — the folder becomes a
                  copyable directory (.pnds 组 + set.json + README).
                  Empty folders and the protected Utilities folder
                  disable with the reason, like every gated item. */}
                <ContextMenuItem
                  data-testid="menu-export-setlist"
                  disabled={
                    menuFolderProtected || menuFolder.projectPaths.length === 0
                  }
                  icon={<Package />}
                  description={t(
                    menuFolderProtected
                      ? 'sidebar.setlistExportProtectedReason'
                      : menuFolder.projectPaths.length === 0
                        ? 'sidebar.setlistExportEmptyReason'
                        : 'sidebar.menu.exportFolderDescription'
                  )}
                  onSelect={() => {
                    pendingMenuActionRef.current = () => {
                      void exportSetlistFolder(menuFolder.id)
                    }
                  }}
                >
                  {t('sidebar.exportSetlistFolder')}
                </ContextMenuItem>
              </>
            )}
          </ContextMenuGroup>
          {menuFolder && (
            <>
              {!menuFolderProtected && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuGroup aria-labelledby={folderOrderId}>
                    <ContextMenuLabel id={folderOrderId}>
                      {t('sidebar.menu.folderOrder')}
                    </ContextMenuLabel>
                    {([-1, 1] as const).map(direction => {
                      const step = rtl ? (direction === -1 ? 1 : -1) : direction
                      return (
                        <ContextMenuItem
                          key={direction}
                          icon={direction < 0 ? <ArrowLeft /> : <ArrowRight />}
                          disabled={
                            step < 0
                              ? menuFolderIndex === 0
                              : menuFolderIndex === userFolders.length - 1
                          }
                          onSelect={() => {
                            pendingMenuActionRef.current = () =>
                              moveFolder(step)
                          }}
                        >
                          {t(
                            direction < 0
                              ? 'sidebar.moveFolderLeft'
                              : 'sidebar.moveFolderRight'
                          )}
                        </ContextMenuItem>
                      )
                    })}
                  </ContextMenuGroup>
                </>
              )}
              <ContextMenuSeparator />
              <ContextMenuGroup aria-labelledby={folderRemovalId}>
                <ContextMenuLabel id={folderRemovalId}>
                  {t('sidebar.menu.folderRemoval')}
                </ContextMenuLabel>
                <ContextMenuItem
                  data-testid="menu-delete-folder"
                  variant="destructive"
                  disabled={menuFolderProtected}
                  icon={<Trash2 />}
                  description={t(
                    menuFolderProtected
                      ? 'sidebar.utilitiesProtected'
                      : 'sidebar.menu.deleteFolderDescription'
                  )}
                  onSelect={() => {
                    pendingMenuActionRef.current = () =>
                      setPendingDeleteFolderId(menuFolder.id)
                  }}
                >
                  {t('sidebar.deleteFolder')}
                </ContextMenuItem>
              </ContextMenuGroup>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <AlertDialog
        open={pendingDeleteFolderId !== null}
        onOpenChange={openState => {
          if (!openState) setPendingDeleteFolderId(null)
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={event => {
            event.preventDefault()
            const selected = useProjectStore.getState().activeFolderId ?? HOME
            const target = menuTrigger.current?.isConnected
              ? menuTrigger.current
              : (tabRefs.current.get(selected) ?? trigger.current)
            target?.focus({ preventScroll: true })
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('sidebar.deleteFolderTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('sidebar.deleteFolderMessage', {
                name: pendingDeleteFolder
                  ? folderDisplayName(pendingDeleteFolder)
                  : '',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {t('sidebar.deleteFolderCancel')}
            </AlertDialogCancel>
            <AlertDialogAction autoFocus onClick={confirmDeleteFolder}>
              {t('sidebar.deleteFolderConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
