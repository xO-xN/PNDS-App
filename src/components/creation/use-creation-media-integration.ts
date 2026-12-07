import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  commands,
  type MediaIntegrationSubmission,
  type PendingIntegrationSource,
} from '@/lib/tauri-bindings'
import { useAssistantStore } from '@/store/assistant-store'
import { useCreationFilesStore } from '@/store/creation-files-store'
import { useCreationPendingStore } from '@/store/creation-pending-store'
import { useCreationStore } from '@/store/creation-store'

export function useCreationMediaIntegration(
  identity: string,
  disabled: boolean
) {
  const { t } = useTranslation()
  const media = useCreationPendingStore(state => state.media)
  const removing = useCreationPendingStore(state => state.removing)
  const files = useCreationStore(state => state.workspace?.files)
  const fileRevision = useCreationFilesStore(state => state.revision)
  const phase = useAssistantStore(state => state.phase)
  const [scan, setScan] = useState<{
    key: string
    sources: PendingIntegrationSource[]
  }>()
  const [scanRevision, setScanRevision] = useState(0)
  const [observed, setObserved] = useState<{
    identity: string
    submission: MediaIntegrationSubmission | null
  }>()
  const [startError, setStartError] = useState<{
    identity: string
    id: string
    detail: string
  }>()
  const retry = useRef<string | null>(null)
  const attempted = useRef<{ identity: string; id: string } | null>(null)

  const submission =
    observed?.identity === identity ? observed.submission : null
  const sizes = new Set(media.map(entry => entry.size))
  const canMatch = files?.some(
    file =>
      sizes.has(file.size) &&
      /\.(wav|mp3|aiff?|flac|m4a|png|jpe?g|gif|webp)$/i.test(file.path)
  )
  const key = canMatch
    ? JSON.stringify([
        identity,
        fileRevision,
        scanRevision,
        submission?.id,
        media.map(({ id, version }) => [id, version]),
      ])
    : null

  useEffect(() => {
    if (disabled || !key) return
    let live = true
    void commands
      .listCreationIntegratedPendingMedia(identity)
      .then(result => {
        if (
          live &&
          useCreationStore.getState().workspace?.project.identity === identity
        ) {
          setScan({ key, sources: result.status === 'ok' ? result.data : [] })
        }
      })
      .catch(() => {
        if (live) setScan(undefined)
      })
    return () => {
      live = false
    }
  }, [identity, disabled, key])

  useEffect(() => {
    if (disabled) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const current = () =>
      live &&
      useCreationStore.getState().workspace?.project.identity === identity
    async function poll() {
      try {
        const result =
          await commands.getCreationMediaIntegrationSubmission(identity)
        if (!current() || result.status === 'error') return
        const request = result.data
        setObserved({ identity, submission: request })
        if (
          !request ||
          request.checking ||
          useAssistantStore.getState().phase !== 'idle' ||
          (retry.current !== request.id &&
            (request.error ||
              (attempted.current?.identity === identity &&
                attempted.current.id === request.id)))
        )
          return
        retry.current = null
        attempted.current = { identity, id: request.id }
        setStartError(undefined)
        try {
          const started = await commands.startCreationMediaIntegrationCheck(
            identity,
            request.id
          )
          if (current() && started.status === 'error')
            setStartError({
              identity,
              id: request.id,
              detail: started.error.detail,
            })
        } catch {
          if (current()) setStartError({ identity, id: request.id, detail: '' })
        }
      } catch {
        // Keep the last observed result while a transient transport error settles.
      } finally {
        if (current()) timer = setTimeout(() => void poll(), 1000)
      }
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [identity, disabled])

  const integrated =
    scan?.key === key
      ? scan.sources.filter(source =>
          media.some(
            entry => entry.id === source.id && entry.version === source.version
          )
        )
      : []
  const clearDisabled =
    disabled ||
    phase !== 'idle' ||
    !integrated.length ||
    integrated.some(source => removing.has(source.id))
  const failure =
    submission && !submission.checking
      ? startError?.identity === identity && startError.id === submission.id
        ? startError.detail
        : submission.error
      : null

  async function clear() {
    if (clearDisabled) return false
    try {
      const result = await useCreationPendingStore
        .getState()
        .clearIntegratedMedia(identity, integrated)
      if (
        !result ||
        useCreationStore.getState().workspace?.project.identity !== identity
      )
        return false
      if (result.status === 'ok') {
        toast.success(
          t('creation.pending.integration.cleared', { count: result.data })
        )
        return true
      }
      toast.error(t('creation.pending.integration.changeFailed'), {
        description: result.error.detail,
      })
    } catch {
      if (useCreationStore.getState().workspace?.project.identity !== identity)
        return false
      toast.error(t('creation.pending.integration.changeFailed'))
    }
    setScanRevision(current => current + 1)
    return false
  }

  return {
    integrated,
    clearDisabled,
    clear,
    submission,
    failure,
    retryCheck: () => {
      retry.current = submission?.id ?? null
    },
  }
}
