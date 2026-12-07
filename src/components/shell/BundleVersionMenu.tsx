import * as Menu from '@radix-ui/react-dropdown-menu'
import { Check, ChevronDown } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { BundleIdentities, ProjectCard } from '@/lib/project-cards'
import './bundle-version-menu.css'

export function BundleVersionLabel({
  version,
}: {
  version: string | undefined
}) {
  return (
    <>
      <bdi className="desktop-project-version">{version}</bdi>
      <ChevronDown size={12} aria-hidden="true" />
    </>
  )
}

export function BundleVersionMenu({
  card,
  name,
  identities,
  manual,
  runningPath,
  disabled,
  onChoose,
  onOpenChange,
}: {
  card: ProjectCard
  name: string
  identities: BundleIdentities
  manual: string | undefined
  runningPath: string | null
  disabled: boolean
  onChoose: (path: string | null) => void
  onOpenChange?: (open: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const version = identities[card.path]?.version ?? ''
  const autoVersion = identities[card.defaultPath]?.version
  const triggerLabel = t('bundle.versionMenu', { name, version })
  const dir = i18n.dir()

  useEffect(() => {
    if (!open) return
    onOpenChange?.(true)
    return () => onOpenChange?.(false)
  }, [open, onOpenChange])

  return (
    <Menu.Root open={open} onOpenChange={setOpen} modal={false} dir={dir}>
      <Menu.Trigger
        data-bundle-version-trigger=""
        aria-label={triggerLabel}
        title={triggerLabel}
        disabled={disabled}
        className="pnds-bundle-version-trigger pnds-focus-ring shrink-0"
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
      >
        <BundleVersionLabel version={version} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          loop
          className="pnds-bundle-version-menu performance-surface-popover"
          onPointerDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()}
          onContextMenu={event => event.stopPropagation()}
          onKeyDownCapture={event => {
            if (event.key === 'Tab') {
              event.preventDefault()
              setOpen(false)
            }
          }}
        >
          <Menu.RadioGroup
            value={manual && card.members.includes(manual) ? manual : ''}
          >
            <Menu.RadioItem
              value=""
              className="pnds-bundle-version-option pnds-focus-ring"
              onSelect={() => onChoose(null)}
            >
              <VersionCheckmark />
              <span>{t('bundle.useLatest')}</span>
              <bdi className="pnds-bundle-version-note">{autoVersion}</bdi>
            </Menu.RadioItem>
            <Menu.Separator className="pnds-bundle-version-separator" />
            {card.members.map(path => {
              const member = identities[path]
              if (!member) return null
              const running = path === runningPath
              return (
                <Menu.RadioItem
                  key={path}
                  value={path}
                  className="pnds-bundle-version-option pnds-focus-ring"
                  onSelect={() => onChoose(path)}
                >
                  <VersionCheckmark />
                  <bdi>{member.version}</bdi>
                  {running && (
                    <span className="pnds-bundle-version-note">
                      {t('bundle.performing')}
                    </span>
                  )}
                </Menu.RadioItem>
              )
            })}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}

function VersionCheckmark() {
  return (
    <span className="pnds-bundle-version-check" aria-hidden="true">
      <Menu.ItemIndicator>
        <Check size={12} />
      </Menu.ItemIndicator>
    </span>
  )
}
