import { useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import type {
  ControllerMapping,
  ControllerMappingRange,
} from '@/lib/tauri-bindings'
import { configureControllerMappingRange } from '@/store/controller-mapping-store'
import { blurOnEnter } from './blur-on-enter'

interface Props {
  scope: string
  mapping: ControllerMapping
  range: ControllerMappingRange
}

const boundPairs = {
  input: ['inputMin', 'inputMax'],
  target: ['targetMin', 'targetMax'],
} as const

type Bound = (typeof boundPairs)[keyof typeof boundPairs][number]
type RangeDraft = Partial<Record<Bound, string>> & { reversed?: boolean }

export function ControllerMappingRangeFields({ scope, mapping, range }: Props) {
  const { t } = useTranslation()
  const id = useId()
  const editor = useRef<HTMLFormElement>(null)
  const submitted = useRef<RangeDraft | null>(null)
  const [draft, setDraft] = useState<RangeDraft | null>(null)
  const [saveState, setSaveState] = useState<{
    draft: RangeDraft
    status: 'saving' | 'failed'
  } | null>(null)
  const failed = saveState?.draft === draft && saveState?.status === 'failed'
  const name = mapping.target.name || t('controllerMapping.unnamedControl')
  const legal = mapping.target.range

  function commit(form: HTMLFormElement | null, next: RangeDraft | null) {
    if (!form || !next || submitted.current === next) return
    const fields = new FormData(form)
    const values = {
      inputMin: Number(fields.get('inputMin')),
      inputMax: Number(fields.get('inputMax')),
      targetMin: Number(fields.get('targetMin')),
      targetMax: Number(fields.get('targetMax')),
      reversed: next.reversed ?? range.reversed,
    }
    if (
      !form.checkValidity() ||
      values.inputMin >= values.inputMax ||
      values.targetMin > values.targetMax
    ) {
      setSaveState({ draft: next, status: 'failed' })
      return
    }
    submitted.current = next
    setSaveState({ draft: next, status: 'saving' })
    void configureControllerMappingRange(scope, mapping.target.id, values).then(
      saved => {
        if (submitted.current === next) submitted.current = null
        if (saved) setDraft(current => (current === next ? null : current))
        setSaveState(current =>
          current?.draft !== next
            ? current
            : saved
              ? null
              : { draft: next, status: 'failed' }
        )
      }
    )
  }

  return (
    <form
      ref={editor}
      aria-label={t('controllerMapping.rangeFor', { name })}
      aria-describedby={id + 'hint'}
      className="controller-mapping-range"
      onKeyDown={blurOnEnter}
      onSubmit={event => {
        event.preventDefault()
        commit(event.currentTarget, draft)
      }}
    >
      {legal && (
        <p className="controller-mapping-range-limits">
          {t('controllerMapping.legalTargetRange', {
            min: legal.min,
            max: legal.max,
          })}
        </p>
      )}
      {Object.entries(boundPairs).map(([kind, fields]) => (
        <div key={kind} className="controller-mapping-range-pair">
          {fields.map(field => (
            <div key={field}>
              <Label htmlFor={id + field}>
                {t(`controllerMapping.${field}`)}
              </Label>
              <Input
                id={id + field}
                type="number"
                dir="ltr"
                step="any"
                min={kind === 'target' ? legal?.min : undefined}
                max={kind === 'target' ? legal?.max : undefined}
                name={field}
                required
                readOnly={mapping.address.kind !== 'osc' && kind === 'input'}
                value={draft?.[field] ?? range[field]}
                onChange={event => {
                  const value = event.currentTarget.value
                  setDraft(current => ({ ...current, [field]: value }))
                }}
                onBlur={event => commit(event.currentTarget.form, draft)}
              />
            </div>
          ))}
        </div>
      ))}
      <div className="controller-mapping-range-footer">
        <div className="controller-mapping-reverse">
          <Switch
            id={id + 'reverse'}
            checked={draft?.reversed ?? range.reversed}
            onCheckedChange={reversed => {
              const next = { ...draft, reversed }
              setDraft(next)
              commit(editor.current, next)
            }}
          />
          <Label htmlFor={id + 'reverse'}>
            {t('controllerMapping.reverse')}
          </Label>
        </div>
        <p id={id + 'hint'} className="settings-field-description">
          {t('settings.inputAutosave')}
        </p>
      </div>
      {failed && (
        <p role="alert" className="settings-feedback" data-tone="danger">
          {t('controllerMapping.invalidRange')}
        </p>
      )}
    </form>
  )
}
