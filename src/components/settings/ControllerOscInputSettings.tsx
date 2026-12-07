import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { commands, type ControllerOscSettings } from '@/lib/tauri-bindings'
import {
  configureControllerOsc,
  useControllerMappingStore,
} from '@/store/controller-mapping-store'
import { useSettingsStore } from '@/store/settings-store'
import { SettingsField } from './SettingsField'
import { SettingsGroup } from './SettingsGroup'
import { blurOnEnter } from './blur-on-enter'

type OscField = keyof ControllerOscSettings
type FieldStatus = 'saving' | 'failed' | 'invalid'

export function ControllerOscInputSettings() {
  const { t } = useTranslation()
  const osc = useControllerMappingStore(
    state => state.snapshot?.preferences.osc
  )
  const oscError = useControllerMappingStore(state => state.snapshot?.oscError)
  const visible = useSettingsStore(
    state => state.settingsOpen && state.focusSection === 'controllerMapping'
  )
  const [portDraft, setPortDraft] = useState<string | null>(null)
  const [senderDraft, setSenderDraft] = useState<string | null>(null)
  const [recent, setRecent] = useState<string | null>(null)
  const [status, setStatus] = useState<Partial<Record<OscField, FieldStatus>>>(
    {}
  )
  const lanEnabled = osc?.lanEnabled ?? false
  const savedSenders = osc?.lanSenders?.join('\n') ?? ''
  const portError =
    status.port === 'invalid'
      ? 'controller-osc-invalid-port'
      : status.port === 'failed'
        ? 'controller-osc-error'
        : undefined
  const senderFailed = status.lanSenders === 'failed'
  const failed =
    oscError ||
    status.enabled === 'failed' ||
    status.port === 'failed' ||
    status.lanEnabled === 'failed' ||
    (lanEnabled && senderFailed)

  const setFieldStatus = (field: OscField, value?: FieldStatus) =>
    setStatus(current => ({ ...current, [field]: value }))
  const disabled = (field: OscField) => !osc || status[field] === 'saving'

  async function save<Field extends OscField>(
    field: Field,
    value: Required<ControllerOscSettings>[Field],
    clearDraft?: () => void
  ) {
    if (disabled(field)) return
    setFieldStatus(field, 'saving')
    const saved = await configureControllerOsc({ [field]: value })
    setFieldStatus(field, saved ? undefined : 'failed')
    if (saved) {
      clearDraft?.()
      setRecent(null)
    }
  }

  useEffect(() => {
    if (!visible || !osc?.enabled) return
    let live = true
    const read = () => {
      void commands
        .getControllerOscActivity()
        .then(result => {
          if (live && result.status === 'ok') setRecent(result.data)
        })
        .catch(() => undefined)
    }
    read()
    const watcher = setInterval(read, 400)
    return () => {
      live = false
      clearInterval(watcher)
    }
  }, [visible, osc?.enabled, osc?.port, osc?.lanEnabled, savedSenders])

  return (
    <SettingsGroup
      id="controller-osc-settings"
      className="controller-settings-fields"
      title={t('controllerMapping.oscInput')}
      description={t('controllerMapping.localAddress')}
    >
      <SettingsField
        label={t('controllerMapping.oscEnabled')}
        htmlFor="controller-osc-enabled"
      >
        <Switch
          id="controller-osc-enabled"
          checked={osc?.enabled ?? false}
          onCheckedChange={enabled => void save('enabled', enabled)}
          disabled={disabled('enabled')}
        />
      </SettingsField>
      <SettingsField
        label={t('controllerMapping.receivePort')}
        htmlFor="controller-osc-port"
      >
        <Input
          id="controller-osc-port"
          className="controller-osc-port"
          type="number"
          inputMode="numeric"
          dir="ltr"
          min={1}
          max={65535}
          required
          value={portDraft ?? String(osc?.port ?? 9000)}
          disabled={disabled('port')}
          aria-invalid={!!portError || undefined}
          aria-describedby={portError}
          onChange={event => {
            setPortDraft(event.currentTarget.value)
            setFieldStatus('port')
          }}
          onBlur={event => {
            if (portDraft === null) return
            const input = event.currentTarget
            if (!input.validity.valid) {
              setFieldStatus('port', 'invalid')
              return
            }
            void save('port', input.valueAsNumber, () => setPortDraft(null))
          }}
          onKeyDown={blurOnEnter}
        />
        {status.port === 'invalid' && (
          <p
            id="controller-osc-invalid-port"
            role="alert"
            className="settings-feedback"
            data-tone="danger"
          >
            {t('controllerMapping.oscInvalidPort')}
          </p>
        )}
      </SettingsField>
      <SettingsField
        label={t('controllerMapping.lanEnabled')}
        htmlFor="controller-osc-lan"
      >
        <Switch
          id="controller-osc-lan"
          checked={lanEnabled}
          onCheckedChange={enabled => void save('lanEnabled', enabled)}
          disabled={disabled('lanEnabled')}
        />
      </SettingsField>
      {lanEnabled && (
        <SettingsField
          className="controller-osc-sender-field"
          label={t('controllerMapping.lanSenders')}
          description={
            <span id="controller-osc-senders-hint">
              {t('controllerMapping.lanSendersHint')}
            </span>
          }
          htmlFor="controller-osc-senders"
        >
          <Textarea
            id="controller-osc-senders"
            className="settings-field-input controller-osc-senders"
            dir="ltr"
            rows={3}
            spellCheck={false}
            value={senderDraft ?? savedSenders}
            disabled={disabled('lanSenders')}
            aria-invalid={senderFailed || undefined}
            aria-describedby={
              senderFailed
                ? 'controller-osc-senders-hint controller-osc-error'
                : 'controller-osc-senders-hint'
            }
            onChange={event => {
              setSenderDraft(event.currentTarget.value)
              setFieldStatus('lanSenders')
            }}
            onBlur={() => {
              if (senderDraft === null) return
              const addresses = senderDraft.split(/[\s,]+/).filter(Boolean)
              void save('lanSenders', addresses, () => setSenderDraft(null))
            }}
            onKeyDown={blurOnEnter}
          />
        </SettingsField>
      )}
      <SettingsField
        label={t('controllerMapping.recentInput')}
        htmlFor="controller-osc-latest"
      >
        <output id="controller-osc-latest" dir="ltr">
          {(osc?.enabled && recent) || '—'}
        </output>
      </SettingsField>
      {failed && (
        <p
          id="controller-osc-error"
          role="alert"
          className="controller-settings-message"
        >
          {t('controllerMapping.oscFailed')}
        </p>
      )}
    </SettingsGroup>
  )
}
