import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowDown, ArrowUp, Play, Square, SquareTerminal } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/search-field'
import {
  endReviewedCreationTerminal,
  isTerminalEndReviewCurrent,
  returnToCreationTerminal,
  terminalActivityWarning,
  type TerminalEndReview,
} from '@/lib/creation-terminal-leave'
import type { TerminalSearchResult } from '@/lib/project-terminal-search'
import {
  focusCreationTerminal,
  moveCreationTerminalSearch,
  openCreationTerminal,
  releaseCreationTerminalView,
  reportedCreationTerminalActivity,
  setCreationTerminalVisible,
  useCreationTerminalStore,
  visitCreationTerminal,
  watchCreationTerminalSearch,
} from '@/store/creation-terminal-store'

const SEARCH_INPUT_PAUSE_MS = 200

function EndTerminalButton({
  identity,
  sessionId,
  generation,
  disabled,
}: {
  identity: string
  sessionId: string | null
  generation: number
  disabled: boolean
}) {
  const { t } = useTranslation()
  const activity = useCreationTerminalStore(s => s.activity)
  const shown: TerminalEndReview = {
    identity,
    sessionId,
    generation,
    activity,
    hasSession: true,
  }
  const warning = terminalActivityWarning(activity)
  const label = t('creation.terminal.end')
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          data-terminal-action="end"
          size="sm"
          variant="ghost"
          className="text-xs text-muted-foreground hover:text-destructive"
          aria-label={label}
          title={label}
          disabled={disabled}
        >
          <Square className="size-3.5" aria-hidden="true" />
          <span className="creation-terminal-action-label">{label}</span>
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent
        onCloseAutoFocus={event => {
          if (warning && returnToCreationTerminal(shown)) event.preventDefault()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{t('creation.terminal.endTitle')}</AlertDialogTitle>
          <AlertDialogDescription>
            {warning && `${t(warning)} `}
            {t(
              activity === 'idle'
                ? 'creation.terminal.endIdle'
                : 'creation.terminal.endMessage'
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>
            {t(warning ? 'creation.terminal.return' : 'close.cancel')}
          </AlertDialogCancel>
          <AlertDialogAction
            data-terminal-action="confirm-end"
            disabled={disabled}
            onClick={event => {
              const canEnd = () =>
                !useCreationTerminalStore.getState().leavePending
              if (!canEnd() || !isTerminalEndReviewCurrent(shown)) {
                event.preventDefault()
                return
              }
              void endReviewedCreationTerminal(shown, canEnd)
            }}
          >
            {t('creation.terminal.end')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function CreationTerminal({
  identity,
  active,
  focusRevision,
}: {
  identity: string
  active: boolean
  focusRevision: number
}) {
  const { t } = useTranslation()
  const host = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const searchControlHost = useRef<HTMLDivElement>(null)
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const searchFocusRequested = useRef(false)
  const searchId = useId()
  const searchStatus = useId()
  const [searchOpen, setSearchOpen] = useState(false)
  const [keepSearchTrigger, setKeepSearchTrigger] = useState(false)
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [completedSearch, setCompletedSearch] = useState<
    (TerminalSearchResult & { query: string; sessionId: string }) | null
  >(null)
  const owner = useCreationTerminalStore(s => s.identity)
  const activity = useCreationTerminalStore(s =>
    reportedCreationTerminalActivity(s, identity)
  )
  const ownedPhase = useCreationTerminalStore(s => s.phase)
  const phase = owner === identity ? ownedPhase : 'idle'
  const error = useCreationTerminalStore(s => s.error)
  const exitCode = useCreationTerminalStore(s => s.exitCode)
  const hasSession = useCreationTerminalStore(s => s.hasSession)
  const sessionId = useCreationTerminalStore(s => s.sessionId)
  const generation = useCreationTerminalStore(s => s.generation)
  const leavePending = useCreationTerminalStore(s => s.leavePending)
  const previousOwner = hasSession && owner !== identity
  const status = previousOwner
    ? t('creation.terminal.previous')
    : activity
      ? t(`creation.terminal.reported.${activity}`)
      : t(`creation.terminal.${phase}`, { code: exitCode ?? '?' })
  const searchable = owner === identity && !!sessionId && hasSession
  const result =
    searchOpen &&
    active &&
    searchable &&
    !composing &&
    completedSearch?.query === query &&
    completedSearch.sessionId === sessionId
      ? completedSearch
      : null
  const canNavigate = result !== null && result.total > 1
  const matchCount = result
    ? t('creation.terminal.search.count', {
        current: result.current,
        total: result.total,
      })
    : undefined
  useEffect(() => {
    const element = host.current
    if (!element) return
    if (active) visitCreationTerminal(identity, element, focusRevision)
    return () => releaseCreationTerminalView(identity, element)
  }, [identity, active, focusRevision])
  useEffect(() => {
    setCreationTerminalVisible(identity, active)
  }, [identity, active, focusRevision])
  useEffect(() => {
    if (!active) {
      searchFocusRequested.current = searchOpen
    } else if (searchOpen && searchFocusRequested.current) {
      searchFocusRequested.current = false
      searchInput.current?.focus()
      searchInput.current?.select()
    }
  }, [searchOpen, active])
  useEffect(() => {
    const element = host.current
    if (
      !searchOpen ||
      !active ||
      !searchable ||
      !element ||
      composing ||
      !query.trim()
    )
      return
    let unwatch: (() => void) | undefined
    const timer = setTimeout(() => {
      unwatch = watchCreationTerminalSearch(identity, element, query, counts =>
        setCompletedSearch({ ...counts, query, sessionId })
      )
    }, SEARCH_INPUT_PAUSE_MS)
    return () => {
      clearTimeout(timer)
      unwatch?.()
    }
  }, [identity, active, searchable, sessionId, query, searchOpen, composing])
  const closeSearch = () => {
    searchFocusRequested.current = false
    setCompletedSearch(null)
    setSearchOpen(false)
    focusCreationTerminal(identity)
  }
  const openSearch = () => {
    if (searchOpen) {
      searchInput.current?.focus()
      searchInput.current?.select()
    } else {
      setKeepSearchTrigger(document.activeElement === searchTrigger.current)
      searchFocusRequested.current = true
      setSearchOpen(true)
    }
  }
  const searchControl = (
    <div
      role={searchOpen ? 'search' : undefined}
      aria-label={searchOpen ? t('creation.terminal.search.label') : undefined}
      className="creation-terminal-search pnds-inline-search"
      data-expanded={searchOpen}
      data-can-navigate={canNavigate}
      data-disabled={!searchable || undefined}
      onClick={event => {
        if (searchOpen && event.target === event.currentTarget)
          searchInput.current?.focus()
      }}
      onPointerEnter={event => {
        if (event.pointerType !== 'mouse' || !searchable) return
        setKeepSearchTrigger(document.activeElement === searchTrigger.current)
        setSearchOpen(true)
      }}
      onPointerLeave={() => {
        if (
          !query.trim() &&
          !searchControlHost.current?.contains(document.activeElement)
        )
          setSearchOpen(false)
      }}
      onBlur={event => {
        if (!query.trim() && !event.currentTarget.contains(event.relatedTarget))
          setSearchOpen(false)
      }}
      ref={searchControlHost}
    >
      <div className="creation-terminal-search-actions">
        {canNavigate && (
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('creation.terminal.search.previous')}
              title={t('creation.terminal.search.previous')}
              onClick={() => moveCreationTerminalSearch(identity, -1)}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t('creation.terminal.search.next')}
              title={t('creation.terminal.search.next')}
              onClick={() => moveCreationTerminalSearch(identity, 1)}
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
            </Button>
          </>
        )}
      </div>
      <div
        className="pnds-inline-search-field"
        inert={!searchOpen}
        aria-hidden={!searchOpen || undefined}
      >
        <SearchField
          ref={searchInput}
          id={searchId}
          size="sm"
          variant="secondary"
          clearable={false}
          aria-label={t('creation.terminal.search.label')}
          aria-describedby={result ? searchStatus : undefined}
          title={matchCount}
          placeholder={t('creation.terminal.search.placeholder')}
          disabled={!searchable}
          tabIndex={searchOpen ? 0 : -1}
          value={query}
          onValueChange={value => {
            setCompletedSearch(null)
            setQuery(value)
          }}
          onCompositionStart={() => {
            setCompletedSearch(null)
            setComposing(true)
          }}
          onCompositionEnd={() => setComposing(false)}
          onKeyDown={event => {
            if (
              event.key === 'Enter' &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault()
              event.stopPropagation()
              if (result?.total)
                moveCreationTerminalSearch(identity, event.shiftKey ? -1 : 1)
            }
          }}
        />
      </div>
      {result && (
        <span
          id={searchStatus}
          role="status"
          aria-live="polite"
          className="pnds-search-count"
        >
          {matchCount}
        </span>
      )}
      <button
        ref={searchTrigger}
        type="button"
        className="pnds-inline-search-trigger pnds-focus-ring"
        hidden={searchOpen && !keepSearchTrigger}
        disabled={!searchable}
        aria-label={t('creation.terminal.search.open')}
        title={t('creation.terminal.search.open')}
        aria-expanded={searchOpen}
        aria-controls={searchId}
        onBlur={() => setKeepSearchTrigger(false)}
        onClick={openSearch}
      />
    </div>
  )
  return (
    <section
      data-terminal-phase={phase}
      aria-label={t('creation.terminal.title')}
      className="creation-terminal flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={event => {
        if (!active || event.nativeEvent.isComposing || event.keyCode === 229)
          return
        if (
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          event.key.toLowerCase() === 'f' &&
          searchable
        ) {
          event.preventDefault()
          event.stopPropagation()
          openSearch()
        } else if (
          event.key === 'Escape' &&
          searchOpen &&
          event.target instanceof Node &&
          searchControlHost.current?.contains(event.target)
        ) {
          event.preventDefault()
          event.stopPropagation()
          closeSearch()
        }
      }}
    >
      <header
        className="creation-terminal-header shrink-0 border-b border-(--pnds-border) px-3 py-2 text-xs"
        data-search-open={searchOpen || undefined}
      >
        <div className="creation-terminal-header-row flex min-w-0 items-center gap-2">
          <SquareTerminal
            className="creation-terminal-status-icon size-3.5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <p
            role="status"
            className="creation-terminal-status"
            data-activity={activity ?? undefined}
            title={status}
          >
            {status}
          </p>
          {searchControl}
          {hasSession ? (
            <EndTerminalButton
              key={generation}
              identity={owner ?? identity}
              sessionId={sessionId}
              generation={generation}
              disabled={
                leavePending ||
                ownedPhase === 'opening' ||
                ownedPhase === 'closing'
              }
            />
          ) : (
            <Button
              data-terminal-action="open"
              size="sm"
              variant="ghost"
              className="text-xs"
              disabled={leavePending}
              onClick={() => {
                if (host.current)
                  void openCreationTerminal(identity, host.current)
              }}
            >
              <Play className="size-3.5" aria-hidden="true" />
              {t('creation.terminal.open')}
            </Button>
          )}
        </div>
      </header>
      {error && (owner === identity || previousOwner) && (
        <p
          role="alert"
          className="shrink-0 whitespace-pre-wrap px-3 py-2 text-xs text-destructive"
        >
          {error}
        </p>
      )}
      <div
        ref={host}
        data-creation-terminal-drop={identity}
        className="min-h-0 flex-1 overflow-hidden"
        dir="ltr"
      />
    </section>
  )
}
