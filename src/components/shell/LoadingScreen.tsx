import { useEffect, useEffectEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useReducedMotion } from 'motion/react'
import { projectDisplayName } from '@/lib/display-names'
import { stopAndReset } from '@/lib/open-project'
import { useProjectStore } from '@/store/project-store'
import { useSessionStore } from '@/store/session-store'
import {
  monitorNavigationRevealed,
  MONITOR_REVEAL_FADE_MS,
  MONITOR_REVEAL_FADE_TRANSITION,
} from '@/lib/monitor-reveal'
import './loading-screen.css'

const WAVE_STEP_MS = 100
const WAVE_DURATION_MS = 480
const segmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

interface Props {
  onDissolveEnd?: () => void
}

export function LoadingScreen({ onDissolveEnd }: Props) {
  const { t } = useTranslation()
  const status = useSessionStore(state => state.sessionStatus)
  const healthy = useSessionStore(state => state.health !== null)
  const path = useSessionStore(state => state.sessionProjectPath)
  const name = useSessionStore(state => state.projectName)
  const project = useProjectStore(state =>
    path
      ? projectDisplayName(
          path,
          state.projectDisplayNames,
          state.manifestProjectNames,
          state.currentProject,
          name
        )
      : name
  )
  const stage = useSessionStore(state => state.startupStage)
  const internal = useSessionStore(
    state => (state.latestSnapshot?.audioMode ?? state.audioMode) === 'internal'
  )
  const loaded = useSessionStore(state => state.monitorLoaded)
  const timedOut = useSessionStore(state => state.monitorLoadTimedOut)
  const ready = status === 'ready' && healthy
  const released = ready && monitorNavigationRevealed(loaded, timedOut)

  const total = internal ? 4 : 3
  let completed = 0
  let message = t('loading.projectLive')
  if (ready) {
    completed = loaded ? total : total - 1
    if (loaded) message = t('loading.done')
    else if (timedOut) message = t('loading.timedOut')
    else message = t('loading.monitorLive')
  } else if (internal && stage < 2 && name) {
    completed = 1
    message = t('loading.engineLive')
  } else if (stage >= 2 || name) {
    completed = total - 2
    message = t('loading.serviceLive')
  }
  if (status === 'stopping') message = t('session.stopping')

  const glyphs = segmenter
    ? Array.from(segmenter.segment(message), part => part.segment)
    : [...message]
  const reducedMotion = useReducedMotion()
  const waveLength =
    WAVE_DURATION_MS +
    (glyphs.filter(glyph => glyph.trim()).length - 1) * WAVE_STEP_MS
  // Finish the ready wave during the dissolve. A stalled navigation uses the
  // existing backstop immediately, even if its load arrives late in the fade.
  const delay =
    released && !timedOut && !reducedMotion
      ? Math.max(0, waveLength - MONITOR_REVEAL_FADE_MS)
      : 0
  const finish = useEffectEvent(() => onDissolveEnd?.())
  useEffect(() => {
    if (!released) return
    const id = setTimeout(() => finish(), delay + MONITOR_REVEAL_FADE_MS)
    return () => clearTimeout(id)
  }, [released, delay])

  let beat = 0
  return (
    <div
      data-native-overlay=""
      data-reveal-motion=""
      className="performance-transition-surface project-loading"
      style={{
        opacity: released ? 0 : 1,
        transition: MONITOR_REVEAL_FADE_TRANSITION,
        transitionDelay: delay + 'ms',
      }}
    >
      <div className="project-loading-content">
        <h1 dir="auto">{project ?? t('loading.title')}</h1>
        <div
          className="project-loading-line"
          role="progressbar"
          aria-label={t('loading.title')}
          aria-valuetext={message}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={completed}
        >
          <span style={{ transform: `scaleX(${completed / total})` }} />
        </div>
        <p role="status" aria-atomic="true">
          <span className="sr-only">{message}</span>
          <span key={message} aria-hidden="true">
            {glyphs.map((glyph, index) =>
              glyph.trim() ? (
                <span
                  key={index}
                  className="project-loading-glyph"
                  style={{
                    animationDuration: WAVE_DURATION_MS + 'ms',
                    animationDelay: beat++ * WAVE_STEP_MS + 'ms',
                  }}
                >
                  {glyph}
                </span>
              ) : (
                glyph
              )
            )}
          </span>
        </p>
        <div className="project-loading-actions">
          {!released && status !== 'stopping' && (
            <button
              type="button"
              className="pnds-focus-ring"
              onClick={() => void stopAndReset()}
            >
              {t('loading.cancel')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
