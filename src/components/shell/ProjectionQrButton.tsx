import { useTranslation } from 'react-i18next'
import { toggleProjectionInvitation } from '@/lib/projection-participation'
import { useProjectionStore } from '@/store/projection-store'
import { useCreationStore } from '@/store/creation-store'
import type { ProjectionInvitation } from '@/lib/projection-state'

export function ProjectionQrButton(invitation: ProjectionInvitation) {
  const { t } = useTranslation()
  const creation = useCreationStore(state => state.active)
  const windowExists = useProjectionStore(state => state.windowExists)
  const shown = useProjectionStore(
    state => state.invitation?.url === invitation.url
  )
  if (creation) return null
  return (
    <button
      type="button"
      className="host-client-copy pnds-focus-ring"
      disabled={!windowExists}
      aria-pressed={shown}
      onClick={() => toggleProjectionInvitation(invitation)}
    >
      {t(shown ? 'projection.hideInvitation' : 'projection.showInvitation')}
    </button>
  )
}
