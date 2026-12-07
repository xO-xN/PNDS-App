import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { CreationModules } from './CreationModules'
import { CreationLibraryPanel } from './CreationLibraries'

type ResourceKind = 'modules' | 'libraries'

/** One entry, with each catalog retaining its native adoption/conflict contract. */
export function CreationResources({
  identity,
  disabled,
  open,
  onClose,
  onReturnFocus,
}: {
  identity: string
  disabled: boolean
  open: boolean
  onClose: () => void
  onReturnFocus: () => void
}) {
  const { t } = useTranslation()
  const [kind, setKind] = useState<ResourceKind>('modules')
  const [bothVisited, setBothVisited] = useState(false)
  const [modulesBusy, setModulesBusy] = useState(false)
  const [librariesBusy, setLibrariesBusy] = useState(false)
  const [moduleRevision, setModuleRevision] = useState(0)
  const [libraryRevision, setLibraryRevision] = useState(0)
  const busy = modulesBusy || librariesBusy
  const id = useId()
  const dialog = useRef<HTMLDivElement>(null)
  const tabs = useRef<Record<ResourceKind, HTMLButtonElement | null>>({
    modules: null,
    libraries: null,
  })
  const positions = useRef<Record<ResourceKind, number>>({
    modules: 0,
    libraries: 0,
  })
  const select = (value: ResourceKind) => {
    if (busy || disabled || kind === value) return
    const body = dialog.current?.querySelector<HTMLElement>(
      `[data-resource-kind='${kind}'] .creation-modules-body`
    )
    positions.current[kind] = body?.scrollTop ?? 0
    tabs.current[value]?.focus({ preventScroll: true })
    setBothVisited(true)
    setKind(value)
  }
  useLayoutEffect(() => {
    if (!open) return
    const body = dialog.current?.querySelector<HTMLElement>(
      `[data-resource-kind='${kind}'] .creation-modules-body`
    )
    if (body) body.scrollTop = positions.current[kind]
  }, [kind, open])
  const close = () => {
    if (busy) return
    positions.current = { modules: 0, libraries: 0 }
    setBothVisited(false)
    onClose()
  }
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next) close()
      }}
    >
      <DialogContent
        ref={dialog}
        className="creation-modules-dialog"
        aria-describedby={undefined}
        showCloseButton={false}
        onOpenAutoFocus={event => {
          event.preventDefault()
          dialog.current
            ?.querySelector<HTMLElement>(
              "[role='tabpanel']:not([hidden]) .creation-modules-title"
            )
            ?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          onReturnFocus()
        }}
      >
        <DialogTitle className="sr-only">
          {t('creation.resources.open')}
        </DialogTitle>
        <div
          className="creation-resource-tabs"
          role="tablist"
          aria-label={t('creation.resources.kind')}
        >
          {(['modules', 'libraries'] as const).map(value => (
            <button
              type="button"
              key={value}
              ref={node => {
                tabs.current[value] = node
              }}
              id={`${id}-${value}-tab`}
              role="tab"
              className="pnds-focus-ring"
              tabIndex={kind === value ? 0 : -1}
              aria-selected={kind === value}
              aria-controls={`${id}-${value}`}
              aria-disabled={busy || disabled || undefined}
              onClick={() => select(value)}
              onKeyDown={event => {
                if (
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
                )
                  return
                event.preventDefault()
                select(value === 'modules' ? 'libraries' : 'modules')
              }}
            >
              {t(`creation.resources.${value}`)}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="creation-modules-close pnds-focus-ring"
          aria-label={t(`creation.${kind}.close`)}
          disabled={busy}
          onClick={close}
        >
          <X aria-hidden="true" />
        </button>
        <div
          key={`${identity}-modules`}
          className="creation-resource-panel"
          data-resource-kind="modules"
          id={`${id}-modules`}
          role="tabpanel"
          aria-labelledby={`${id}-modules-tab`}
          hidden={kind !== 'modules'}
        >
          {(kind === 'modules' || bothVisited) && (
            <CreationModules
              identity={identity}
              disabled={disabled}
              busy={modulesBusy}
              setBusy={setModulesBusy}
              onClose={close}
              catalogRevision={moduleRevision}
              onChanged={() => setLibraryRevision(value => value + 1)}
            />
          )}
        </div>
        <div
          key={`${identity}-libraries`}
          className="creation-resource-panel"
          data-resource-kind="libraries"
          id={`${id}-libraries`}
          role="tabpanel"
          aria-labelledby={`${id}-libraries-tab`}
          hidden={kind !== 'libraries'}
        >
          {(kind === 'libraries' || bothVisited) && (
            <CreationLibraryPanel
              identity={identity}
              disabled={disabled}
              busy={librariesBusy}
              setBusy={setLibrariesBusy}
              onClose={close}
              catalogRevision={libraryRevision}
              onChanged={() => setModuleRevision(value => value + 1)}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
