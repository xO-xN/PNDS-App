import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  commands,
  type CreationError,
  type GitRestorePreview,
} from '@/lib/tauri-bindings'
import {
  creationTransportError,
  useCreationStore,
} from '@/store/creation-store'
import {
  selectDirtyPathKey,
  useCreationFilesStore,
} from '@/store/creation-files-store'
import { useSessionStore } from '@/store/session-store'
import { useAssistantStore } from '@/store/assistant-store'
import { CreationErrorNotice } from './CreationErrorNotice'
import { withCreationTerminalLeave } from '@/lib/creation-terminal-leave'

export function CreationGitRestore({
  identity,
  commit,
  onBusyChange,
  onRestored,
}: {
  identity: string
  commit: string
  onBusyChange?: (busy: boolean) => void
  onRestored: () => void
}) {
  const { t } = useTranslation()
  const [preview, setPreview] = useState<GitRestorePreview | null>(null)
  const [error, setError] = useState<CreationError | null>(null)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const live = useRef(true)
  const pending = useRef(false)
  const dirty = useCreationFilesStore(selectDirtyPathKey)
  const running = useSessionStore(
    state =>
      ['starting', 'ready', 'stopping'].includes(state.sessionStatus) ||
      state.commandPending
  )
  const assistantBusy = useAssistantStore(state => state.phase !== 'idle')
  const editable = useCreationStore(
    state => state.workspace?.project.source === 'folder'
  )
  const revision = useCreationFilesStore(state => state.revision)
  const [previewRevision, setPreviewRevision] = useState<number | null>(null)
  const stale = preview !== null && revision !== previewRevision
  const blocked = Boolean(dirty || running || assistantBusy || !editable)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const owns = () =>
    live.current &&
    useCreationStore.getState().workspace?.project.identity === identity
  const run = async (confirm: boolean) => {
    if (
      pending.current ||
      (!saved &&
        (blocked ||
          (confirm &&
            useCreationFilesStore.getState().revision !== previewRevision)))
    )
      return
    pending.current = true
    setBusy(true)
    onBusyChange?.(true)
    setError(null)
    const runRestoreAction = async (action: () => Promise<void>) => {
      try {
        await action()
      } catch (cause) {
        if (owns()) setError(creationTransportError(cause))
      } finally {
        pending.current = false
        onBusyChange?.(false)
        if (owns()) setBusy(false)
      }
    }
    if (!saved && confirm && preview) {
      await withCreationTerminalLeave(applyLeave =>
        runRestoreAction(async () => {
          const project = useCreationStore.getState().workspace?.project
          const runId = useSessionStore.getState().runId
          const isCurrent = () => {
            const session = useSessionStore.getState()
            return (
              owns() &&
              useCreationStore.getState().workspace?.project === project &&
              useCreationFilesStore.getState().revision === previewRevision &&
              !selectDirtyPathKey(useCreationFilesStore.getState()) &&
              session.runId === runId &&
              !session.commandPending &&
              !['starting', 'ready', 'stopping'].includes(
                session.sessionStatus
              ) &&
              useAssistantStore.getState().phase === 'idle'
            )
          }
          await applyLeave({
            isCurrent,
            apply: async () => {
              const result = await commands.confirmCreationGitRestore(
                identity,
                preview.token
              )
              if (!owns()) return
              if (result.status === 'error') {
                setError(result.error)
                if (result.error.code === 'versionConflict')
                  setPreviewRevision(null)
                else setPreview(null)
              } else {
                setSaved(true)
                setPreview(null)
                const synchronized = await useCreationFilesStore
                  .getState()
                  .synchronizeSaved(identity)
                if (!owns()) return
                if (synchronized) {
                  setSaved(false)
                  onRestored()
                } else setError(useCreationFilesStore.getState().error)
              }
            },
          })
        })
      )
      return
    }
    await runRestoreAction(async () => {
      if (saved) {
        const synchronized = await useCreationFilesStore
          .getState()
          .synchronizeSaved(identity)
        if (!owns()) return
        if (synchronized) {
          setSaved(false)
          onRestored()
        } else setError(useCreationFilesStore.getState().error)
      } else {
        const captured = useCreationFilesStore.getState().revision
        const result = await commands.previewCreationGitRestore(
          identity,
          commit
        )
        if (!owns()) return
        if (result.status === 'error') setError(result.error)
        else {
          setPreview(result.data)
          setPreviewRevision(captured)
        }
      }
    })
  }
  return (
    <section
      className="grid gap-2 rounded border border-border p-2"
      aria-label={t('creation.history.restore')}
    >
      <p className="text-xs">{t('creation.history.restoreHint')}</p>
      {saved && <p className="text-xs">{t('creation.files.syncPending')}</p>}
      {blocked && !saved && (
        <p className="text-xs">{t('creation.history.restoreBlocked')}</p>
      )}
      {preview && (
        <>
          <p className="text-xs">{t('creation.history.restoreReview')}</p>
          <ul className="max-h-32 overflow-auto font-mono text-xs">
            {preview.paths.map(path => (
              <li key={path}>{path}</li>
            ))}
          </ul>
          {stale && <p role="alert">{t('creation.history.restoreStale')}</p>}
        </>
      )}
      {error && (
        <CreationErrorNotice
          error={error}
          validationMessage={t('creation.history.restoreFailed')}
        />
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || (!saved && blocked)}
          onClick={() => void run(preview !== null && !stale)}
        >
          {t(
            saved
              ? 'creation.files.retrySync'
              : stale
                ? 'creation.history.restoreReviewAgain'
                : preview
                  ? 'creation.history.restoreConfirm'
                  : 'creation.history.restore'
          )}
        </Button>
        {preview && (
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setPreview(null)}
          >
            {t('creation.cancel')}
          </Button>
        )}
      </div>
    </section>
  )
}
