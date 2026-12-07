import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { MonitorScaleFrame } from '@/components/shell/MonitorScaleFrame'
import { currentResolvedLanguage } from '@/i18n/config'
import { emitProjectionVenueUpdate } from '@/lib/events'
import { pushLocaleToFrame } from '@/lib/locale-bridge'
import { MONITOR_REVEAL_TIMEOUT_MS } from '@/lib/monitor-reveal'
import type { ProjectionVenueContent } from '@/lib/projection-state'
import { pushThemeToFrame } from '@/lib/theme-bridge'
import { cn } from '@/lib/utils'
import {
  currentColorThemeSetting,
  useSettingsStore,
} from '@/store/settings-store'

export function ProjectionVenue({
  content: { url, performanceId, venueRun },
  visible,
  zoom,
  onReady,
}: {
  content: ProjectionVenueContent
  visible: boolean
  zoom: number
  onReady: (run: string) => void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  const theme = useSettingsStore(state => state.colorThemeSetting)
  const iframe = useRef<HTMLIFrameElement>(null)
  const [failed, setFailed] = useState(false)
  const src = useMemo(() => {
    const target = new URL(url)
    target.searchParams.set('pndsPerformanceId', performanceId)
    target.searchParams.set('surface', 'venue')
    target.searchParams.set('theme', currentColorThemeSetting())
    target.searchParams.set('lang', currentResolvedLanguage())
    target.searchParams.set('_r', venueRun)
    return target.toString()
  }, [performanceId, url, venueRun])
  const origin = new URL(src).origin

  useLayoutEffect(() => {
    let phase: 'preparing' | 'ready' | 'failed' = 'preparing'
    const report = (next: 'ready' | 'failed') => {
      if (phase !== 'preparing') return
      phase = next
      clearTimeout(timeout)
      if (next === 'ready') onReady(venueRun)
      else setFailed(true)
      void emitProjectionVenueUpdate({ venueRun, phase: next }).catch(
        () => undefined
      )
    }
    const timeout = setTimeout(
      () => report('failed'),
      MONITOR_REVEAL_TIMEOUT_MS
    )
    const receive = (event: MessageEvent) => {
      if (
        phase === 'failed' ||
        event.source !== iframe.current?.contentWindow ||
        event.origin !== origin ||
        event.data?.performanceId !== performanceId
      )
        return
      if (event.data.type === 'pnds:venue-ready') report('ready')
      if (
        event.data.type === 'pnds:venue-connection' &&
        typeof event.data.connected === 'boolean'
      )
        void emitProjectionVenueUpdate({
          venueRun,
          connected: event.data.connected,
        }).catch(() => undefined)
    }
    window.addEventListener('message', receive)
    return () => {
      clearTimeout(timeout)
      window.removeEventListener('message', receive)
      void emitProjectionVenueUpdate({ venueRun, connected: false }).catch(
        () => undefined
      )
    }
  }, [onReady, origin, performanceId, venueRun])

  const pushAppearance = () => {
    pushThemeToFrame(iframe.current, origin, theme)
    pushLocaleToFrame(iframe.current, origin, locale)
  }
  useEffect(() => {
    pushThemeToFrame(iframe.current, origin, theme)
    pushLocaleToFrame(iframe.current, origin, locale)
  }, [origin, theme, locale])

  if (failed) return null
  return (
    <div
      inert
      className={cn(
        'pointer-events-none absolute inset-0 overflow-hidden bg-black',
        !visible && 'opacity-0'
      )}
    >
      <MonitorScaleFrame zoom={zoom}>
        <iframe
          ref={iframe}
          src={src}
          title={t('projection.venueFrame')}
          className="block h-full w-full border-0"
          tabIndex={-1}
          sandbox="allow-scripts allow-same-origin"
          allow="camera 'none'; microphone 'none'; geolocation 'none'"
          onLoad={pushAppearance}
        />
      </MonitorScaleFrame>
    </div>
  )
}
