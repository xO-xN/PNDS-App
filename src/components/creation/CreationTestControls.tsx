import { useId } from 'react'
import { flushSync } from 'react-dom'
import { useSettingsStore } from '@/store/settings-store'
import { TooltipHint } from '@/components/ui/tooltip'
import { DesktopActionGlass } from '@/components/shell/DesktopActionGlass'
import { useTranslation } from 'react-i18next'
import { useCreationTestStore } from '@/store/creation-test-store'
import { useCreationStore } from '@/store/creation-store'
import { useCreationFilesStore } from '@/store/creation-files-store'
import { useSessionStore } from '@/store/session-store'
import { isValidOscTarget } from '@/lib/preferences'
import { setMasterVolumeTo } from '@/lib/volume-control'
import { useMasterVolumeState } from '@/hooks/use-master-volume'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import type { AudioMode } from '@/lib/tauri-bindings'
import { Info, Play, RotateCcw } from 'lucide-react'
import { CreationSpectrum, CreationSpectrumStats } from './CreationSpectrum'

export function CreationTestControls({
  placement = 'full',
}: {
  placement?: 'pane' | 'bar' | 'full'
}) {
  const { t } = useTranslation()
  const modeId = useId()
  const reasonId = useId()
  const workspace = useCreationStore(state => state.workspace)
  const runtimeProject = useCreationStore(state => state.runtimeProject)
  const opening = useCreationStore(state => state.opening)
  const switching = useCreationStore(state => state.modePhase !== 'idle')
  const manifest = useCreationTestStore(state => state.manifest)
  const merge = useCreationTestStore(state => state.mergeCandidate)
  const mergeRuntime = useCreationTestStore(state => state.mergeRuntime)
  const mode = useCreationTestStore(state => state.audioMode)
  const target = useCreationTestStore(state => state.oscTarget)
  const loading = useCreationTestStore(state => state.loading)
  const refreshing = useCreationTestStore(state => state.refreshing)
  const error = useCreationTestStore(state => state.error)
  const expanded = useCreationTestStore(state => state.expanded)
  const filesPending = useCreationFilesStore(
    state => state.pending.restart > 0 || state.pending.refresh > 0
  )
  const status = useSessionStore(state => state.sessionStatus)
  const pendingChanges = useSessionStore(state => state.pendingChanges)
  const pendingCommand = useSessionStore(state => state.commandPending)
  const path = useSessionStore(state => state.sessionProjectPath)
  const snapshot = useSessionStore(state => state.latestSnapshot)
  const lanIp = useSessionStore(state => state.lanIp)
  const { adjustable, volume, statusKey } = useMasterVolumeState()
  const volumeStatus = statusKey ? t(statusKey) : undefined
  const matches =
    !!workspace &&
    (path === workspace.project.root ||
      (runtimeProject?.root === workspace.project.root &&
        runtimeProject.path === path))
  const applied =
    matches && status === 'ready' && snapshot?.status === 'ready'
      ? snapshot
      : null
  const candidateRun =
    !!merge &&
    mergeRuntime?.candidateId === merge.id &&
    mergeRuntime.identity === merge.identity &&
    path === mergeRuntime.executionPath
  const olderCandidate =
    candidateRun && mergeRuntime.revision !== merge.revision
  const pending =
    !!applied &&
    (pendingChanges ||
      mode !== applied.audioMode ||
      (mode === 'external' && target !== applied.oscTarget))
  const runTone =
    applied && !error && !pending && !filesPending && !olderCandidate
      ? 'neutral'
      : 'primary'
  const blocked =
    pendingCommand || opening || switching || (!!merge && !merge.canTest)
  const busy =
    blocked || refreshing || status === 'starting' || status === 'stopping'
  const invalidTarget = mode === 'external' && !isValidOscTarget(target)
  const unavailable = !workspace
  if (placement !== 'bar' && (unavailable || expanded)) return null
  // Resolve just the first blocker. Recovery never submits a test.
  let reason: string | undefined
  let recover: (() => void) | undefined
  if (opening || switching) reason = t('creation.testGate.working')
  else if (unavailable) reason = t('creation.testGate.workspace')
  else if (status === 'starting' || status === 'stopping')
    reason = t(`creation.testStatus.${status}`)
  else if (pendingCommand || refreshing) reason = t('creation.testGate.working')
  else if (merge && !merge.canTest) reason = t('creation.testGate.merge')
  else if (loading) reason = t('creation.loading')
  else if (!manifest) {
    reason = t('creation.testGate.manifest')
    recover = () => void useCreationTestStore.getState().loadManifest()
  } else if (!lanIp) {
    reason = t('creation.testGate.lan')
    recover = () => useSettingsStore.getState().openSettings('node')
  } else if (invalidTarget) {
    reason = t('creation.testGate.osc')
    recover = () => {
      if (expanded)
        flushSync(() => useCreationTestStore.getState().setExpanded(false))
      document
        .querySelector<HTMLInputElement>('[data-creation-osc-target]')
        ?.focus()
    }
  }
  const runLabel = merge
    ? applied && !candidateRun
      ? t('creation.merge.stopAndTest')
      : candidateRun && applied
        ? t('creation.merge.retest')
        : t('creation.merge.testResult')
    : !workspace
      ? t('creation.startTest')
      : status === 'error' || error
        ? t('creation.retryTest')
        : applied
          ? t('creation.restartTest')
          : t('creation.startTest')
  const runtimeLabel =
    merge && candidateRun && applied
      ? t(
          olderCandidate
            ? 'creation.merge.runningOld'
            : 'creation.merge.testingCandidate'
        )
      : merge && applied
        ? t('creation.merge.originalRunning')
        : applied
          ? t('creation.testRunningAudio', {
              mode: t(`creation.testMode.${applied.audioMode}`),
            })
          : t(`creation.testStatus.${matches ? status : 'idle'}`)
  const runtimeDetails = pending
    ? [runtimeLabel, t('creation.testConfigPending')].join(' · ')
    : runtimeLabel
  const runtimeStatus = (
    <span
      role="status"
      className="creation-test-status"
      data-status={matches ? status : 'idle'}
      title={placement === 'pane' ? runtimeDetails : undefined}
      aria-description={placement === 'pane' ? runtimeDetails : undefined}
    >
      <i aria-hidden="true" />
      {placement === 'pane' && applied
        ? t('creation.audioRunning')
        : runtimeLabel}
    </span>
  )
  return (
    <section
      aria-label={t('creation.liveTest')}
      aria-busy={busy || loading}
      className="creation-test-controls"
      data-placement={placement}
    >
      {placement !== 'bar' && (
        <>
          <header className="creation-test-heading">
            <h2>
              {t(
                candidateRun
                  ? 'creation.merge.previewLabel'
                  : 'creation.liveTest'
              )}
            </h2>
            <div className="creation-test-mode">
              <label htmlFor={modeId}>{t('creation.testAudioLabel')}</label>
              <div className="creation-test-mode-controls">
                {placement === 'pane' && runtimeStatus}
                <Select
                  value={mode}
                  disabled={busy || loading || !manifest}
                  onValueChange={value =>
                    useCreationTestStore.getState().setMode(value as AudioMode)
                  }
                >
                  <SelectTrigger
                    id={modeId}
                    aria-label={t('creation.testAudioMode')}
                    aria-description={
                      placement === 'pane' ? runtimeDetails : undefined
                    }
                    size="sm"
                  >
                    <SelectValue>
                      {placement === 'pane' && pending ? (
                        <>
                          <span className="text-(--pnds-warning-text)">
                            {t('settings.presentation.pending')}
                          </span>
                          {t(`creation.testMode.${mode}`)}
                        </>
                      ) : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {manifest?.audio.supportedModes.map(option => (
                      <SelectItem key={option} value={option}>
                        {t(`creation.testMode.${option}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            {placement !== 'pane' && runtimeStatus}
          </header>
          {placement === 'pane' && (
            <div className="creation-pane-spectrum">
              <CreationSpectrum />
              <CreationSpectrumStats />
            </div>
          )}
          {mode === 'external' && (
            <label className="creation-test-target">
              <span>{t('creation.testOscLabel')}</span>
              <input
                dir="ltr"
                data-creation-osc-target=""
                aria-label={t('creation.testOscTarget')}
                aria-invalid={invalidTarget}
                className="pnds-focus-ring"
                value={target}
                disabled={busy}
                onChange={event =>
                  useCreationTestStore.getState().setTarget(event.target.value)
                }
              />
            </label>
          )}
          {invalidTarget && (
            <p className="creation-test-note">{t('creation.testOscInvalid')}</p>
          )}
          {pending && placement !== 'pane' && (
            <p role="status" className="creation-test-note">
              {t('creation.testConfigPending')}
            </p>
          )}
        </>
      )}
      {placement !== 'pane' && (
        <div className="creation-test-actions">
          <div className="creation-run-control">
            <TooltipHint content={reason ?? t('creation.testSavedHint')}>
              <Button
                size="sm"
                className={
                  placement === 'bar'
                    ? 'creation-test-run desktop-session-action'
                    : 'creation-test-run'
                }
                data-desktop-tone={placement === 'bar' ? runTone : undefined}
                aria-description={
                  pending ? t('creation.testConfigPending') : undefined
                }
                aria-describedby={reason ? reasonId : undefined}
                disabled={Boolean(reason)}
                onClick={() => {
                  void useCreationTestStore.getState().run()
                }}
              >
                {placement === 'bar' && <DesktopActionGlass />}
                {applied ? (
                  <RotateCcw aria-hidden="true" />
                ) : (
                  <Play aria-hidden="true" />
                )}
                {runLabel}
              </Button>
            </TooltipHint>
            {reason &&
              (recover ? (
                <button
                  id={reasonId}
                  type="button"
                  className="creation-run-recovery pnds-focus-ring"
                  onClick={recover}
                >
                  {reason}
                </button>
              ) : (
                <span
                  id={reasonId}
                  className="creation-run-reason"
                  role="status"
                >
                  {reason}
                </span>
              ))}
          </div>
          {placement !== 'bar' && applied && adjustable && (
            <label className="creation-test-gain">
              <span>{t('creation.testGain')}</span>
              <input
                aria-label={t('creation.testGain')}
                aria-valuetext={volume === null ? volumeStatus : undefined}
                type="range"
                min={0}
                max={100}
                value={volume ?? 0}
                onChange={event =>
                  setMasterVolumeTo(Number(event.target.value))
                }
              />
              <span>{volume === null ? '—' : `${Math.round(volume)}%`}</span>
              {volumeStatus && <span role="status">{volumeStatus}</span>}
            </label>
          )}
          {placement !== 'bar' && (
            <details className="creation-test-help">
              <summary
                className="creation-icon-button pnds-focus-ring"
                aria-label={t('creation.testInfo')}
              >
                <Info aria-hidden="true" />
              </summary>

              <div>
                <p>{t('creation.testSavedOnly')}</p>
                <p>{t('creation.testGlobalAudio')}</p>
              </div>
            </details>
          )}
        </div>
      )}
      {placement === 'pane' && !lanIp && (
        <p className="creation-test-note">{t('creation.testLanMissing')}</p>
      )}
      {placement === 'pane' && !manifest && !loading && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void useCreationTestStore.getState().loadManifest()
          }}
        >
          {t('creation.readSavedManifest')}
        </Button>
      )}
    </section>
  )
}
