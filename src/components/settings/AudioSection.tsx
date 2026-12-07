import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  commands,
  type AudioInputDevice,
  type AudioOutputDevice,
} from '@/lib/tauri-bindings'
import {
  FALLBACK_SAMPLE_RATES,
  SYSTEM_DEFAULT_DEVICE,
  updatePreferences,
} from '@/lib/preferences'
import { logger } from '@/lib/logger'
import { useSessionStore } from '@/store/session-store'
import { useProjectStore } from '@/store/project-store'
import { useSettingsStore } from '@/store/settings-store'
import { useCreationStore } from '@/store/creation-store'
import { useCreationTestStore } from '@/store/creation-test-store'
import { flagSessionConfigChange } from '@/lib/session-flow'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cn } from '@/lib/utils'
import type { SettingsSection } from '@/store/settings-store'

import { SectionTitle } from './SectionTitle'
import { SettingsGroup } from './SettingsGroup'

/** 48000 → "48 kHz", 44100 → "44.1 kHz" — compact enough for the row,
 * precise enough for the audio domain. */
function formatSampleRate(rate: number): string {
  return `${rate / 1000} kHz`
}

/** #58: the once-per-launch guard for the missing-saved-device toast — a
 * panel that reopens must not re-warn about the same absence. */
let missingDeviceWarned = false
const INPUT_OFF = 'off'
const INPUT_UID_PREFIX = 'uid:'

function deviceLabel(
  device: { name: string; uid?: string | null },
  devices: readonly { name: string }[]
): string {
  const hasDuplicate = devices.some(
    candidate => candidate !== device && candidate.name === device.name
  )
  return device.uid && hasDuplicate
    ? `${device.name} · ${device.uid}`
    : device.name
}

/**
 * Issue #21: the settings Audio section — the App's global sample rate
 * (the sole audio authority since #20) as an inline select, the same
 * control pattern as the language setting.
 *
 * #58: the output device moved here from the sidebar settings card and
 * joined the rate's semantics — App-global preference, applied at the
 * NEXT project start. Both rows stay editable while a session runs: the
 * change persists immediately, the running session keeps the audio
 * configuration it was spawned with. Only actual Internal runtime differences
 * appear below the corresponding next-start field. The list
 * enumerates at the effective sample rate; each entry shows its channel
 * count there, channel-poor entries stay selectable with the red
 * `Nch → Hch` loss marker (§7.6).
 *
 * The offered rates are the standard rates supported across all enumerated
 * output devices (the backend dedupes, sorts ascending, and falls back to
 * the fixed standard list on enumeration failure — so this query can only
 * fail at the transport level, which degrades to the same list here).
 *
 * Query discipline like the Ports section: once on mount (= panel open,
 * Radix unmounts closed dialogs), no polling, and a taken-down panel
 * never applies a stale response.
 */
export function AudioSection({
  section,
  compact = false,
}: {
  section: SettingsSection
  compact?: boolean
}) {
  const { t } = useTranslation()
  const sampleRateSetting = useSettingsStore(state => state.sampleRateSetting)
  const inputDeviceUid = useSettingsStore(state => state.inputDeviceUid)
  const outputDeviceUid = useSettingsStore(state => state.outputDeviceUid)
  const sessionStatus = useSessionStore(state => state.sessionStatus)
  const applied = useSessionStore(state =>
    state.sessionStatus === 'ready' && state.latestSnapshot?.status === 'ready'
      ? state.latestSnapshot
      : null
  )
  const outputDevice = useSessionStore(state => state.outputDevice)
  const creationActive = useCreationStore(state => state.active)
  const creationChannels = useCreationTestStore(
    state => state.manifest?.audio.outputChannels
  )
  const performanceChannels =
    useProjectStore(
      state => state.currentProject?.manifest.audio.outputChannels
    ) ?? 2
  const projectChannels = creationActive
    ? (creationChannels ?? 2)
    : performanceChannels
  const [rates, setRates] = useState<number[] | null>(null)
  const [devices, setDevices] = useState<AudioOutputDevice[]>([])
  const [inputDevices, setInputDevices] = useState<AudioInputDevice[]>([])
  const [savingInput, setSavingInput] = useState(false)

  const prefix = compact ? 'quick' : 'settings'
  const deviceId = `${prefix}-output-device`
  const inputId = `${prefix}-input-device`
  const rateId = `${prefix}-sample-rate`

  useEffect(() => {
    let stale = false
    void commands.listSupportedSampleRates().then(
      offered => {
        if (!stale) setRates(offered)
      },
      error => {
        if (stale) return
        logger.warn('Failed to list supported sample rates', { error })
        setRates([...FALLBACK_SAMPLE_RATES])
      }
    )
    return () => {
      stale = true
    }
  }, [])

  // #58: device capabilities at the EFFECTIVE sample rate — the rate row
  // below owns the rate, this list follows it. Re-queries when the rate
  // changes (the offered rates clamp it, so the query stays bounded).
  useEffect(() => {
    let stale = false
    void commands.listOutputDevices(sampleRateSetting).then(result => {
      if (stale) return
      if (result.status !== 'ok') {
        logger.warn('Failed to list output devices', { error: result.error })
        setDevices([])
        return
      }
      setDevices(result.data.devices)
      // A saved device the hardware no longer offers falls back to the
      // system default — once per launch, with a toast (the sidebar row
      // this replaces warned the same way).
      const saved = useSessionStore.getState().outputDevice
      const savedUid = useSettingsStore.getState().outputDeviceUid
      if (
        saved !== SYSTEM_DEFAULT_DEVICE &&
        !useSettingsStore.getState().inputDeviceUid &&
        !result.data.devices.some(device =>
          savedUid ? device.uid === savedUid : device.name === saved
        ) &&
        !missingDeviceWarned
      ) {
        missingDeviceWarned = true
        useSessionStore.getState().setOutputDevice(SYSTEM_DEFAULT_DEVICE)
        useSettingsStore.getState().setOutputDeviceUid(null)
        void updatePreferences({ outputDevice: null, outputDeviceUid: null })
        toast.warning(t('settings.deviceMissingTitle'), {
          description: t('settings.deviceMissingToast', { device: saved }),
        })
      }
    })
    void commands.listInputDevices(sampleRateSetting).then(
      result => {
        if (stale) return
        if (result.status === 'ok') {
          setInputDevices(result.data)
          return
        }
        logger.warn('Failed to list input devices', { error: result.error })
        setInputDevices([])
      },
      error => {
        if (stale) return
        logger.warn('Failed to list input devices', { error })
        setInputDevices([])
      }
    )
    return () => {
      stale = true
    }
    // t rides along: i18next's t is stable, so this never re-fires the
    // query — it only satisfies the dependency lint.
  }, [sampleRateSetting, t])

  // The fallback list covers the wait and the failure; a saved preference
  // the current hardware no longer offers stays visible (and selectable
  // as-is) rather than silently rendering a blank or wrong value.
  const offered = rates ?? FALLBACK_SAMPLE_RATES
  const options = offered.includes(sampleRateSetting)
    ? offered
    : [...offered, sampleRateSetting].sort((a, b) => a - b)

  // §7.6: capability of the currently selected entry — the system default
  // row reflects the real default device's channels.
  const defaultDevice = devices.find(device => device.isDefault)
  const namedOutputs = devices.filter(device => device.name === outputDevice)
  const selectedOutput =
    outputDevice === SYSTEM_DEFAULT_DEVICE
      ? defaultDevice
      : outputDeviceUid
        ? devices.find(device => device.uid === outputDeviceUid)
        : namedOutputs.length === 1
          ? namedOutputs[0]
          : undefined
  const outputSelection =
    outputDevice === SYSTEM_DEFAULT_DEVICE
      ? SYSTEM_DEFAULT_DEVICE
      : (outputDeviceUid ?? selectedOutput?.uid ?? outputDevice)
  const selectedInput = inputDevices.find(
    device => device.uid === inputDeviceUid
  )
  const selectedDefaultChannels = defaultDevice?.maxOutputChannels
  const selectedChannels = selectedOutput?.maxOutputChannels
  const insufficient =
    selectedChannels !== undefined && selectedChannels < projectChannels
  const internal = applied?.audioMode === 'internal' ? applied : null
  // The snapshot names the device resolved at spawn; the preference may still
  // mean "system default". Wait for enumeration before comparing that policy.
  const outputLabel =
    outputDevice === SYSTEM_DEFAULT_DEVICE
      ? `${t('sidebar.systemDefault')}${defaultDevice ? ` · ${defaultDevice.name}` : ''}`
      : selectedOutput
        ? deviceLabel(selectedOutput, devices)
        : outputDevice
  const inputLabel = selectedInput
    ? deviceLabel(selectedInput, inputDevices)
    : t(
        inputDeviceUid
          ? 'settings.inputDeviceUnavailable'
          : 'settings.inputDisabled'
      )
  const deviceChanged =
    !!internal?.outputDevice &&
    !!selectedOutput &&
    (internal.outputDeviceUid && selectedOutput.uid
      ? internal.outputDeviceUid !== selectedOutput.uid
      : internal.outputDevice !== selectedOutput.name)
  const inputChanged =
    internal != null &&
    (internal.requestedAudioInputChannels ?? 0) > 0 &&
    (internal.audioInput?.uid ?? null) !== inputDeviceUid
  const rateChanged =
    internal?.appliedSampleRate != null &&
    internal.appliedSampleRate !== sampleRateSetting
  const restartPending =
    compact && (deviceChanged || inputChanged || rateChanged)
  const restartHintId = `${deviceId}-restart`

  const audioFields = (
    <>
      {/* #58: output device (moved from the sidebar settings card) — the
          §7.6 display contract travels intact: channel counts per entry,
          channel-poor entries stay selectable with the red loss text, and
          the closed trigger carries the loss as a small red dot whose
          specifics live in its tooltip/sr-only text. Sits above the rate
          row (user-requested): the physical output comes first, the rate
          configures it. */}
      <div className="settings-field">
        <Label htmlFor={deviceId} className="settings-field-label">
          {t('settings.outputDevice')}
        </Label>
        <div className="settings-field-control">
          <Select
            value={outputSelection}
            onValueChange={value => {
              const selected =
                value === SYSTEM_DEFAULT_DEVICE
                  ? undefined
                  : devices.find(
                      device => (device.uid ?? device.name) === value
                    )
              const name =
                value === SYSTEM_DEFAULT_DEVICE
                  ? null
                  : (selected?.name ?? value)
              const uid = selected?.uid ?? null
              useSessionStore
                .getState()
                .setOutputDevice(name ?? SYSTEM_DEFAULT_DEVICE)
              useSettingsStore.getState().setOutputDeviceUid(uid)
              void updatePreferences({
                outputDevice: name,
                outputDeviceUid: uid,
              })
              flagSessionConfigChange()
            }}
          >
            <SelectTrigger
              id={deviceId}
              aria-label={t('settings.outputDevice')}
              aria-describedby={
                restartPending
                  ? restartHintId
                  : !compact && deviceChanged
                    ? `${deviceId}-current`
                    : undefined
              }
              className="w-full min-w-0"
            >
              <span className="flex min-w-0 flex-1 items-center gap-1.5 text-start">
                {restartPending && (
                  <span id={restartHintId} className="settings-audio-restart">
                    {t('settings.audioPendingRestart')}
                  </span>
                )}
                <span className="truncate" title={outputLabel}>
                  {outputLabel}
                </span>
                {!compact && insufficient && (
                  <span
                    data-testid="device-insufficient-hint"
                    title={t('sidebar.deviceInsufficient', {
                      projectChannels,
                      deviceChannels: selectedChannels,
                    })}
                    className="ms-auto flex shrink-0 items-center"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-(--pnds-danger)"
                    />
                    <span className="sr-only">
                      {t('sidebar.deviceInsufficient', {
                        projectChannels,
                        deviceChannels: selectedChannels,
                      })}
                    </span>
                  </span>
                )}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SYSTEM_DEFAULT_DEVICE}>
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate">
                    {t('sidebar.systemDefault')}
                    {defaultDevice ? ` · ${defaultDevice.name}` : ''}
                  </span>
                  {selectedDefaultChannels !== undefined && (
                    <span className="shrink-0 text-(--pnds-text-secondary)">
                      {t('sidebar.deviceChannelCount', {
                        channels: selectedDefaultChannels,
                      })}
                    </span>
                  )}
                </span>
              </SelectItem>
              {devices.map(device => {
                const deviceInsufficient =
                  device.maxOutputChannels < projectChannels
                const label = deviceLabel(device, devices)
                return (
                  <SelectItem
                    key={device.uid ?? device.name}
                    value={device.uid ?? device.name}
                    className={cn(
                      'pe-9',
                      deviceInsufficient && 'opacity-40 hover:opacity-60'
                    )}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate" title={label}>
                        {label}
                      </span>
                      <span
                        className={cn(
                          'shrink-0',
                          deviceInsufficient
                            ? 'font-manrope text-[10px] leading-none font-semibold text-(--pnds-danger)'
                            : 'text-(--pnds-text-secondary)'
                        )}
                      >
                        {deviceInsufficient
                          ? t('sidebar.deviceInsufficient', {
                              projectChannels,
                              deviceChannels: device.maxOutputChannels,
                            })
                          : t('sidebar.deviceChannelCount', {
                              channels: device.maxOutputChannels,
                            })}
                      </span>
                      {deviceInsufficient && (
                        <span className="sr-only">
                          {t('sidebar.deviceInsufficientHint', {
                            deviceChannels: device.maxOutputChannels,
                            projectChannels,
                            loss: projectChannels - device.maxOutputChannels,
                          })}
                        </span>
                      )}
                    </span>
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
          {!compact && deviceChanged && (
            <p id={`${deviceId}-current`} className="settings-field-difference">
              {t('settings.presentation.currentValue', {
                value: internal?.outputDevice,
              })}
            </p>
          )}
        </div>
      </div>
      <div className="settings-field">
        <Label htmlFor={inputId} className="settings-field-label">
          {t('settings.inputDevice')}
        </Label>
        <div className="settings-field-control">
          <Select
            value={
              inputDeviceUid
                ? `${INPUT_UID_PREFIX}${inputDeviceUid}`
                : INPUT_OFF
            }
            disabled={savingInput}
            onValueChange={value => {
              const uid =
                value === INPUT_OFF
                  ? null
                  : value.slice(INPUT_UID_PREFIX.length)
              setSavingInput(true)
              void updatePreferences({ inputDeviceUid: uid }).then(saved => {
                setSavingInput(false)
                if (saved) {
                  useSettingsStore.getState().setInputDeviceUid(uid)
                  const snapshot = useSessionStore.getState().latestSnapshot
                  if ((snapshot?.requestedAudioInputChannels ?? 0) > 0)
                    flagSessionConfigChange()
                } else {
                  toast.error(t('settings.inputDeviceSaveFailed'))
                }
              })
            }}
          >
            <SelectTrigger
              id={inputId}
              aria-label={t('settings.inputDevice')}
              aria-describedby={compact ? undefined : `${inputId}-hint`}
              className="w-full min-w-0"
            >
              <span className="truncate" title={inputLabel}>
                {inputLabel}
              </span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={INPUT_OFF}>
                {t('settings.inputDisabled')}
              </SelectItem>
              {inputDevices.map(device => {
                const label = deviceLabel(device, inputDevices)
                return (
                  <SelectItem
                    key={device.uid}
                    value={`${INPUT_UID_PREFIX}${device.uid}`}
                    disabled={device.maxInputChannels === 0}
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate" title={label}>
                        {label}
                      </span>
                      <span className="shrink-0 text-(--pnds-text-secondary)">
                        {t('sidebar.deviceChannelCount', {
                          channels: device.maxInputChannels,
                        })}
                      </span>
                    </span>
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
          {!compact && (
            <p id={`${inputId}-hint`} className="settings-field-difference">
              {selectedInput?.maxInputChannels === 0
                ? t('settings.inputDeviceRateUnavailable', {
                    rate: formatSampleRate(sampleRateSetting),
                  })
                : t('settings.inputDeviceHint')}
            </p>
          )}
          {!compact && inputChanged && (
            <p className="settings-field-difference">
              {t('settings.presentation.currentValue', {
                value:
                  internal?.audioInput?.name ?? t('settings.inputDisabled'),
              })}
            </p>
          )}
        </div>
      </div>
      <div className="settings-field">
        <Label htmlFor={rateId} className="settings-field-label">
          {t('settings.sampleRate')}
        </Label>
        <div className="settings-field-control">
          <Select
            value={String(sampleRateSetting)}
            onValueChange={value => {
              const rate = Number(value)
              useSettingsStore.getState().setSampleRateSetting(rate)
              flagSessionConfigChange()
              void updatePreferences({ sampleRate: rate })
            }}
          >
            <SelectTrigger
              id={rateId}
              aria-describedby={
                restartPending
                  ? restartHintId
                  : !compact && rateChanged
                    ? `${rateId}-current`
                    : undefined
              }
              className="w-full min-w-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map(rate => (
                <SelectItem key={rate} value={String(rate)}>
                  {formatSampleRate(rate)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!compact && rateChanged && internal?.appliedSampleRate != null && (
            <p id={`${rateId}-current`} className="settings-field-difference">
              {t('settings.presentation.currentValue', {
                value: formatSampleRate(internal.appliedSampleRate),
              })}
            </p>
          )}
        </div>
      </div>
    </>
  )

  return (
    <section
      id={`${prefix}-section-${section}`}
      aria-labelledby={compact ? undefined : `${prefix}-${section}-title`}
      aria-label={compact ? t('settings.audio') : undefined}
      data-compact={compact || undefined}
      className={cn('settings-section', compact && 'settings-section-compact')}
    >
      {!compact && (
        <SectionTitle
          id={`${prefix}-${section}-title`}
          className="settings-section-heading"
        >
          {t('settings.audio')}
        </SectionTitle>
      )}
      {!compact && (
        <div className="settings-runtime">
          <span data-running={sessionStatus === 'ready' || undefined}>
            {sessionStatus === 'starting'
              ? t('session.starting')
              : sessionStatus === 'stopping'
                ? t('session.stopping')
                : t(
                    sessionStatus === 'ready'
                      ? 'settings.presentation.running'
                      : 'settings.presentation.notRunning'
                  )}
          </span>
          {applied?.audioMode && (
            <span>
              {internal?.channelPlan
                ? t('settings.presentation.internalChannels', {
                    count: internal.channelPlan.projectChannels,
                  })
                : t(`sidebar.audioMode.${applied.audioMode}`)}
            </span>
          )}
        </div>
      )}
      {!compact &&
        (applied?.audioMode === 'external' ||
          applied?.audioMode === 'none') && (
          <p className="settings-notice">
            {t('settings.presentation.internalPreferences')}
          </p>
        )}
      {compact ? (
        audioFields
      ) : (
        <SettingsGroup
          title={t('settings.presentation.audioGroup')}
          description={t('settings.presentation.audioGroupHint')}
          footer={
            deviceChanged || rateChanged ? (
              <span>{t('settings.presentation.nextStart')}</span>
            ) : undefined
          }
        >
          {audioFields}
        </SettingsGroup>
      )}
    </section>
  )
}
