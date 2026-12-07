import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { openUrl } from '@tauri-apps/plugin-opener'
import { Button } from '@/components/ui/button'
import { DialogFooter } from '@/components/ui/dialog'
import { commands, type AudioMode } from '@/lib/tauri-bindings'
import {
  CreationGitHubAccount,
  GithubErrorNotice,
} from './CreationGitHubAccount'
import { CreationGitHubRepositoryField } from './CreationGitHubRepositoryField'
import {
  refreshGithubAuth,
  setGithubAccount,
  unwrapGithub,
  useGithubAuth,
  useGithubAuthStore,
  useGithubRepositories,
  type GithubTemplateBackupCheck,
  type GithubTemplateBackupTarget,
} from './creation-github-data'

type CheckResult = { target: string } & (
  | { status: 'checked'; result: GithubTemplateBackupCheck }
  | { status: 'error'; error: unknown }
)

const TEMPLATE_REPOSITORIES: Record<AudioMode, string> = {
  internal: 'xO-xN/PNDS-Template',
  external: 'xO-xN/PNDS-Template-External',
  none: 'xO-xN/PNDS-Template-None',
}

export function CreationGitHubTemplateBackup({
  identity,
  audioMode,
  branch,
  head,
  disabled,
  onClose,
  onReview,
}: {
  identity: string
  audioMode: AudioMode
  branch: string | null
  head: string | null
  disabled: boolean
  onClose: () => void
  onReview: (target: GithubTemplateBackupTarget) => void
}) {
  const { t } = useTranslation()
  const { status: auth, error: authError } = useGithubAuth(true)
  const accountId = auth?.account?.id ?? null
  const accountGeneration = useGithubAuthStore(state => state.generation)
  const catalog = useGithubRepositories(accountId)
  const repositories = (catalog.repositories ?? []).filter(repo => repo.canPush)
  const [selectedId, setSelectedId] = useState('')
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<CheckResult | null>(null)
  const [browserError, setBrowserError] = useState<unknown>(null)
  const selected = repositories.find(repo => repo.id === selectedId)
  const target = selected
    ? JSON.stringify([
        identity,
        branch,
        head,
        accountId,
        accountGeneration,
        catalog.revision,
        selected.id,
        selected.fullName,
        selected.defaultBranch,
        selected.private,
      ])
    : null
  const current = result?.target === target ? result : null
  const checked = current?.status === 'checked' ? current.result : null
  const verifiedTarget =
    checked?.verification.status === 'ready' &&
    branch === checked.repository.defaultBranch &&
    head
      ? {
          repositoryId: checked.repository.id,
          fullName: checked.repository.fullName,
          branch,
          head,
          remoteHead: checked.verification.remoteHead,
          private: checked.repository.private,
        }
      : null

  const createRepository = async () => {
    setBrowserError(null)
    try {
      await openUrl(
        `https://github.com/${TEMPLATE_REPOSITORIES[audioMode]}/generate`
      )
    } catch (cause) {
      setBrowserError(cause)
    }
  }
  const verifyRepository = async () => {
    if (!selected || !target || checking || disabled) return
    setChecking(true)
    setResult(null)
    try {
      const result = unwrapGithub(
        await commands.githubVerifyTemplateBackup(
          identity,
          selected.fullName,
          selected.id
        )
      )
      const repository = result.repository
      const sameSelection =
        repository.fullName === selected.fullName &&
        repository.defaultBranch === selected.defaultBranch &&
        repository.private === selected.private
      if (
        repository.id !== selected.id ||
        (result.verification.status === 'ready' && !sameSelection)
      ) {
        setResult({
          status: 'error',
          target,
          error: { type: 'templateTargetChanged' },
        })
      } else {
        setResult({ status: 'checked', target, result })
      }
    } catch (error) {
      setResult({ status: 'error', target, error })
    } finally {
      setChecking(false)
    }
  }

  return (
    <>
      <div>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={createRepository}
        >
          {t('creation.github.templateBackup.create')}
        </Button>
      </div>
      {browserError !== null && <GithubErrorNotice error={browserError} />}
      {auth?.account ? (
        <fieldset disabled={disabled || checking}>
          <CreationGitHubRepositoryField
            auth={auth}
            catalog={catalog}
            repositories={repositories}
            selected={selected?.id ?? ''}
            onSelect={id => {
              setSelectedId(id)
              setResult(null)
            }}
          />
        </fieldset>
      ) : (
        <CreationGitHubAccount
          status={auth}
          error={authError}
          onRefresh={() => void refreshGithubAuth()}
          onConnected={setGithubAccount}
        />
      )}
      {current?.status === 'error' && (
        <GithubErrorNotice error={current.error} />
      )}
      {checked && (
        <p
          role={checked.verification.status === 'ready' ? 'status' : 'alert'}
          className={
            checked.verification.status === 'ready'
              ? 'break-words text-sm'
              : 'break-words text-sm text-(--pnds-danger)'
          }
        >
          {t(
            `creation.github.templateBackup.verification.${checked.verification.status}`,
            {
              repository: checked.repository.fullName,
              branch: checked.repository.defaultBranch,
              version:
                checked.verification.status === 'ready'
                  ? checked.verification.templateVersion
                  : undefined,
            }
          )}
        </p>
      )}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={onClose}
        >
          {t('creation.git.close')}
        </Button>
        <Button
          type="button"
          variant={verifiedTarget ? 'outline' : 'default'}
          disabled={disabled || checking || !selected}
          onClick={verifyRepository}
        >
          {t(
            checking
              ? 'creation.github.templateBackup.checking'
              : 'creation.github.templateBackup.verify'
          )}
        </Button>
        {verifiedTarget && (
          <Button
            type="button"
            disabled={disabled || checking}
            onClick={() => onReview(verifiedTarget)}
          >
            {t('creation.github.templateBackup.review')}
          </Button>
        )}
      </DialogFooter>
    </>
  )
}
