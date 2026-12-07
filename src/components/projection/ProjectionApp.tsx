import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { isTauri } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { currentResolvedLanguage } from '@/i18n/config'
import {
  emitProjectionZoom,
  onProjectionAction,
  onProjectionLocale,
  onProjectionState,
  onProjectionTheme,
  PROJECTION_WINDOW_LABEL,
  requestProjectionState,
} from '@/lib/events'
import { commands } from '@/lib/tauri-bindings'
import { attachSessionSnapshotMirror } from '@/lib/session-snapshot-mirror'
import type { SessionSnapshot } from '@/lib/tauri-bindings'
import { applyZoomAction, DEFAULT_MONITOR_ZOOM } from '@/store/session-store'
import {
  currentColorThemeSetting,
  useSettingsStore,
} from '@/store/settings-store'
import { setColorThemeAttribute } from '@/lib/color-theme'
import {
  buildThemeMessage,
  readThemePalette,
  pushThemeToFrame,
} from '@/lib/theme-bridge'
import { buildLocaleMessage, pushLocaleToFrame } from '@/lib/locale-bridge'
import { buildMonitorUrl } from '@/lib/monitor-url'
import {
  monitorNavigationRevealed,
  MONITOR_REVEAL_TIMEOUT_MS,
  MONITOR_REVEAL_FADE_MS,
  MONITOR_REVEAL_FADE_TRANSITION,
} from '@/lib/monitor-reveal'
import { isPageZoomDeclaration } from '@/lib/projection-handshake'
import {
  clientProjectionContent,
  projectionContent,
  projectionContentKey,
  type ProjectionContent,
  type ProjectionInvitation,
  type ProjectionWindowState,
} from '@/lib/projection-state'
import { readProjectCover, readProjectReadme } from '@/lib/project-readme'
import { parseReadmeCoverPage } from '@/lib/readme-cover-page'
import { utilityCoverPage, utilityIdFromPath } from '@/lib/builtin-utilities'
import { HelpMarkdown } from '@/components/help/HelpMarkdown'
import { ProjectCoverPage } from '@/components/readme/ProjectCoverPage'
import { MonitorScaleFrame } from '@/components/shell/MonitorScaleFrame'
import { ProjectionVenue } from './ProjectionVenue'
import { logger } from '@/lib/logger'
import { cn } from '@/lib/utils'
import { NativeProjectPage } from '@/components/NativeProjectPage'
import type { NativeProjectTransport } from '@/lib/native-project-page'

/**
 * v1.5.0 (#129): the projection window's THIN root (ADR-0006) — the
 * venue screen. No AppShell boots here: the page mirrors the backend's
 * session snapshot (broadcast events + the getSessionState restore,
 * re-fetched on focus/visibility like the main shell — an occluded
 * WKWebView suspends JS and drops queued events), derives what to show
 * through the pure projectionContent machine. A declared audience page
 * prepares behind the intro and reveals when it reports a valid frame.
 * Older projects keep their monitor projection:
 *
 * - monitor — the same page the main window shows, assembled the same
 *   way (#39 address snapshot semantics, #49/#54 `?theme=`/`?lang=`
 *   first-frame parameters snapshotted per navigation, #50 reveal gate
 *   with the timeout backstop, the theme/locale bridges);
 * - 投影待机 — themed background, PNDS wordmark, 「无演出」.
 *
 * The stage below mounts only once the first snapshot has settled, so
 * its useState initializer captures that first content directly — a
 * session already 开演'd when the window (re)opens lands on the monitor
 * with no 简介 flash. Every LATER content change (standby↔简介↔monitor,
 * a project switch's address change) cross-fades through the themed
 * cover — the audience never sees a hard cut (spec #128: 投影内容切换
 * 都是渐变). The window reveals itself once its first snapshot settles
 * (#51 anti-flash; a failed restore still reveals — never an invisible
 * window).
 *
 * v1.5.0 (#130): the content is GATED — a session on stage holds the
 * 简介 (the project's README, or its name card) from the Starting
 * snapshot until the conductor opens the gate (▶ / ⌘⏎ → the
 * Rust-authoritative toggleProjectionStart command; the flag arrives
 * with the next session snapshot, so both windows move together).
 */

/** The venue screen's monitor half — one navigation per remount. */
function ProjectionMonitor({
  content,
  zoom,
  reloadNonce,
  onZoomOwnership,
}: {
  content: Extract<ProjectionContent, { kind: 'monitor' }>
  /**
   * The monitor branch's EFFECTIVE zoom — the window's own #131
   * value, or 100 while the page holds the §14 zoom ownership (#135).
   */
  zoom: number
  /** #131: ⌘⇧R's cache-buster — rides the URL only when > 0. */
  reloadNonce: number
  /** #135 (§14): reports the navigation's zoom ownership to the App. */
  onZoomOwnership: (ownedByPage: boolean) => void
}) {
  // v1.2.3 (#44)/v1.3.0 (#54): the bridges keep a LIVE session recolored
  // and re-localized; the URL below carries the same values only as
  // first-frame parameters, snapshotted per navigation.
  const colorTheme = useSettingsStore(state => state.colorThemeSetting)
  const { i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  const monitorOrigin = new URL(`http://${content.host}:${content.port}`).origin
  // The MonitorView contract (#39/#49/#54): the src is snapshotted per
  // NAVIGATION (mount, address change, reload) — a live theme or language
  // switch must NOT retarget the src; the bridges push the new values
  // instead. Both are therefore read from their live sources inside the
  // memo, never from the render-time values above. #131: the reload
  // nonce rides the URL as the `_r` cache-buster (only an explicit ⌘⇧R
  // bumps it — same semantics as the main window's). #134: this copy
  // loads onto the venue screen, so the navigation ALWAYS carries
  // `surface=venue` — the project may branch on it (contract §14);
  // the main window's monitor view never sends it.
  const iframeSrc = useMemo(
    () =>
      buildMonitorUrl(content.host, content.port, {
        theme: currentColorThemeSetting(),
        lang: currentResolvedLanguage(),
        surface: 'venue',
        reload: reloadNonce,
      }),
    [content.host, content.port, reloadNonce]
  )
  return (
    <MonitorNavigation
      key={`${content.generation ?? 'legacy'}:${iframeSrc}`}
      src={iframeSrc}
      origin={monitorOrigin}
      colorTheme={colorTheme}
      locale={locale}
      generation={content.generation}
      zoom={zoom}
      onZoomOwnership={onZoomOwnership}
    />
  )
}

/**
 * One monitor navigation (an address change or reload remounts this
 * whole subtree, which is what resets the #50 reveal gate per
 * navigation).
 */
function MonitorNavigation({
  src,
  origin,
  colorTheme,
  locale,
  generation,
  zoom,
  onZoomOwnership,
}: {
  src: string
  origin: string
  colorTheme: string
  locale: string
  generation?: string
  zoom: number
  /** #135 (§14): reports the navigation's zoom ownership upward. */
  onZoomOwnership: (ownedByPage: boolean) => void
}) {
  const nativePage = isTauri() && !!generation
  const nativeTransport = useRef<NativeProjectTransport | null>(null)
  const [navigationId] = useState(() => crypto.randomUUID())
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  // #50: the reveal gate — released by the iframe's own load event or
  // the timeout backstop; the themed cover hides the still-loading page
  // behind the App theme.
  const [loaded, setLoaded] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const revealed = monitorNavigationRevealed(loaded, timedOut)
  useEffect(() => {
    if (revealed) return
    const id = setTimeout(() => setTimedOut(true), MONITOR_REVEAL_TIMEOUT_MS)
    return () => clearTimeout(id)
  }, [revealed])
  // Initial push + re-push on theme/language switch.
  useEffect(() => {
    if (nativePage) {
      nativeTransport.current?.postMessage(
        buildThemeMessage(colorTheme, readThemePalette()),
        origin
      )
      nativeTransport.current?.postMessage(buildLocaleMessage(locale), origin)
      return
    }
    pushThemeToFrame(iframeRef.current, origin, colorTheme)
    pushLocaleToFrame(iframeRef.current, origin, locale)
  }, [colorTheme, locale, origin, nativePage])

  // #135 (§14 handshake): the embedded page declares at load that IT
  // owns the zoom — postMessage up to this host. Only THIS iframe's
  // own window is trusted (the same rule as the guest-focus gate:
  // anything else flying by — another window, the page's own
  // postMessage traffic — must not move the ownership), and only the
  // exact declaration grants it; every other message is silently
  // ignored, never an error.
  useEffect(() => {
    const handleHandshake = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      if (!isPageZoomDeclaration(event.data)) return
      onZoomOwnership(true)
    }
    window.addEventListener('message', handleHandshake)
    return () => window.removeEventListener('message', handleHandshake)
  }, [onZoomOwnership])

  // The ownership is PER-NAVIGATION (the issue's lifecycle rule):
  // every fresh navigation — the src key above remounts this subtree
  // on an address change or ⌘⇧R reload — and this navigation's END
  // (the content swap away from the monitor unmounts it) return
  // ownership to the App default; the page re-declares after each
  // load.
  useEffect(() => {
    onZoomOwnership(false)
    return () => onZoomOwnership(false)
  }, [onZoomOwnership])

  return (
    <div className="relative h-full w-full overflow-hidden bg-black">
      {/* #131: the shared §v1.1.1 zoom frame (same mechanism as the main
          window's MonitorView — each window its own VALUE); the reveal
          cover is a SIBLING and never scales (仅作用 monitor 内容). */}
      <MonitorScaleFrame zoom={zoom}>
        {nativePage ? (
          <NativeProjectPage
            target={{
              role: 'projection',
              generation: generation ?? '',
              url: src,
              navigation: `projection:${generation}:${navigationId}:${src}`,
            }}
            title="Project monitor"
            onReady={transport => {
              nativeTransport.current = transport
            }}
            onMessage={data => {
              if (isPageZoomDeclaration(data)) onZoomOwnership(true)
            }}
            onLoad={() => {
              setLoaded(true)
              nativeTransport.current?.postMessage(
                { type: 'pnds:focus', version: 1 },
                origin
              )
              nativeTransport.current?.postMessage(
                buildThemeMessage(colorTheme, readThemePalette()),
                origin
              )
              nativeTransport.current?.postMessage(
                buildLocaleMessage(locale),
                origin
              )
            }}
          />
        ) : (
          <iframe
            ref={iframeRef}
            src={src}
            title="Project monitor"
            className="block h-full w-full border-0"
            onLoad={() => {
              setLoaded(true)
              // #135 follow-up (venue report): hand the page DOM focus.
              // Keyboard events dispatch to the DOM-focused FRAME, and
              // the venue page lives in this cross-origin iframe — until
              // now only a click into the content focused it, so its ⌘±
              // zoom listeners never armed (the window-key and
              // first-responder halves the reveal's focus already
              // provide). Parent-side element.focus() crosses origins;
              // nothing in this thin root ever steals it back (the
              // covers are pointer-events-none once transparent).
              iframeRef.current?.focus()
              pushThemeToFrame(iframeRef.current, origin, colorTheme)
              pushLocaleToFrame(iframeRef.current, origin, locale)
            }}
          />
        )}
      </MonitorScaleFrame>
      {/* #50 reveal cover — appears INSTANTLY over a loading iframe,
          fades out once the gate releases (data-reveal-motion exempts
          the fade from Brutal's instant rule). */}
      <div
        aria-hidden
        data-testid="projection-reveal-cover"
        data-native-page-cover=""
        data-reveal-motion=""
        className={cn(
          'absolute inset-0 bg-(--pnds-bg)',
          revealed && 'pointer-events-none opacity-0'
        )}
        style={
          revealed ? { transition: MONITOR_REVEAL_FADE_TRANSITION } : undefined
        }
      />
    </div>
  )
}

function ProjectionQr({ invitation }: { invitation: ProjectionInvitation }) {
  const { t } = useTranslation()
  return (
    <div
      className="absolute inset-0 z-50 grid place-items-center bg-black/55 p-8"
      data-native-page-cover=""
    >
      <div className="flex max-w-[min(90vw,48rem)] flex-col items-center gap-4 rounded-xl bg-white p-6 text-black shadow-lg">
        <img
          src={invitation.dataUrl}
          alt={t('projection.invitationAlt')}
          className="aspect-square w-[min(56vh,60vw)] object-contain [image-rendering:pixelated]"
        />
        <bdi dir="ltr" className="text-center font-mono text-lg break-all">
          {invitation.url}
        </bdi>
      </div>
    </div>
  )
}

/** The venue screen's idle half — themed, bilingual, never a dead page. */
function ProjectionStandby() {
  const { t } = useTranslation()
  return (
    <div
      data-testid="projection-standby"
      className="flex h-full w-full flex-col items-center justify-center gap-6 bg-(--pnds-bg)"
    >
      {/* ps- compensates the tracking's trailing space so the wordmark
          optically centers. */}
      <span className="ps-[0.35em] text-5xl font-semibold tracking-[0.35em] text-(--pnds-text-secondary) select-none">
        PNDS
      </span>
      <span className="text-sm text-(--pnds-text-secondary)">
        {t('projection.standby')}
      </span>
    </div>
  )
}

/**
 * v1.5.0 (#130): the 简介 — what the venue screen holds from the Load's
 * Starting snapshot until the conductor 开演s. The project's root
 * README renders through #125's channel (read keyed by path AND locale,
 * so a language switch re-reads into that language's variant) with the
 * SAME composition as the main window's README panel (user report after
 * #130: the venue screen must show the cover page, not raw markdown): a
 * cover-format README renders the creator-designed title page
 * (ProjectCoverPage — fixed canvas, top metadata, lower-left rippling
 * title and right-side introduction); any other README stays
 * the plain document view, still text-only (v1.5 scope — images hidden,
 * anchor clicks never navigate this webview). No README (or an
 * unreadable one) falls back to the project-name card — a missing file
 * must not break the venue screen's look (spec story 23).
 *
 * v1.5.0 polish (follow-up report: the projection showed the utilities
 * as markdown/name card while the app window had the info page): a
 * staged BUILT-IN UTILITY holds its info page here too — the SAME
 * utilityCoverPage model the main area renders (alias title, ink
 * diamond, centered one-liner, "PNDS Utility" pill), framed by the same
 * stage box as a cover README. No README read is issued (utilities
 * carry none) and no PreflightDock — the venue screen is a display,
 * not an operator surface.
 */
function ProjectionIntro({
  content,
  zoom,
}: {
  content: Extract<ProjectionContent, { kind: 'intro' }>
  /** The window's remembered zoom percent — applied per branch (see
   *  the branch comments); never a transform on text. */
  zoom: number
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  // The utility route short-circuits everything README below.
  const utilityId = utilityIdFromPath(content.projectPath)
  // The last completed read, keyed by the path and locale it belongs
  // to — the ProjectReadme pattern: a change renders "still reading"
  // (the name card) until the new read lands, with no synchronous
  // reset and no stale cross-project flash.
  const [loaded, setLoaded] = useState<{
    path: string
    locale: string
    readme: string | null
  } | null>(null)
  useEffect(() => {
    if (utilityId !== null || content.remote) return
    let cancelled = false
    void readProjectReadme(content.projectPath, locale).then(read => {
      if (!cancelled) {
        setLoaded({ path: content.projectPath, locale, readme: read.readme })
      }
    })
    return () => {
      cancelled = true
    }
  }, [content.projectPath, content.remote, locale, utilityId])
  const settled =
    loaded !== null &&
    loaded.path === content.projectPath &&
    loaded.locale === locale
  const markdown = content.remote
    ? content.remote.readme
    : settled
      ? loaded.readme
      : null

  // The cover-format parse is pure — an unparseable README is simply
  // "not the format" and keeps the document view (ProjectReadme's rule).
  const coverPage = markdown !== null ? parseReadmeCoverPage(markdown) : null
  const wantsCover = coverPage !== null

  // The cover image, keyed by path (a cover is locale-independent) —
  // one fetch per project, only when the format actually wants one.
  // Same keyed-state pattern as `loaded`: no synchronous reset, no
  // stale image across projects.
  const [coverLoaded, setCoverLoaded] = useState<{
    path: string
    cover: string | null
  } | null>(null)
  useEffect(() => {
    if (!wantsCover || content.remote) return
    let cancelled = false
    void readProjectCover(content.projectPath).then(result => {
      if (!cancelled) {
        setCoverLoaded({ path: content.projectPath, cover: result.cover })
      }
    })
    return () => {
      cancelled = true
    }
  }, [content.projectPath, content.remote, wantsCover])
  const coverImage = content.remote
    ? content.remote.cover
    : coverLoaded !== null && coverLoaded.path === content.projectPath
      ? coverLoaded.cover
      : null

  // The projection is a display: no anchor click ever navigates this
  // webview (the stranded-app lesson from the main window) and nothing
  // leaves for a browser mid-performance — every link is a no-op.
  const swallowAnchor = (event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('a')) event.preventDefault()
  }

  if (utilityId !== null) {
    // The utility info page in the projection's own framing — the same
    // stage box a cover README gets (the composition's cq sizes scale
    // to the frame; see the cover branch below for the zoom math), the
    // page model shared with the app window's UtilityIntro.
    return (
      <div
        data-testid="projection-intro"
        data-intro-view="utility"
        className="relative h-full w-full overflow-hidden bg-(--pnds-bg) animate-[fade-in_0.8s_ease-in]"
      >
        <div
          data-testid="projection-cover-stage"
          // A fresh layout per zoom repairs old WebKit cq invalidation.
          key={`utility-stage:${zoom}`}
          className="absolute inset-0 flex flex-col"
        >
          <ProjectCoverPage
            page={utilityCoverPage(
              utilityId,
              t(`utilities.intro.${utilityId}`, { defaultValue: '' })
            )}
            cover={null}
            headerNote="PNDS Utility"
            centerBandText
            surface="projection"
            zoom={zoom}
          />
        </div>
      </div>
    )
  }
  if (markdown === null) {
    return (
      <div
        data-testid="projection-intro"
        data-intro-view="card"
        className="flex h-full w-full flex-col items-center justify-center bg-(--pnds-bg) p-10"
        // CSS `zoom` is a LAYOUT zoom in WebKit — the name re-rasterizes
        // at the effective scale (crisp), unlike a transform on text.
        style={{ zoom: zoom / 100 }}
      >
        <span className="max-w-full truncate text-center text-4xl font-semibold text-(--pnds-text-secondary)">
          {content.projectName ?? 'PNDS'}
        </span>
      </div>
    )
  }
  if (coverPage !== null) {
    // ProjectCoverPage fits the same fixed canvas and safety gutters as the App,
    // then applies the operator's remembered projection zoom.
    return (
      <div
        data-testid="projection-intro"
        data-intro-view="cover"
        className="relative h-full w-full overflow-hidden bg-(--pnds-bg) animate-[fade-in_0.8s_ease-in]"
      >
        <div
          data-testid="projection-cover-stage"
          // Retain a fresh layout per zoom step for older WebKit versions.
          key={`cover-stage:${zoom}`}
          className="absolute inset-0 flex flex-col"
        >
          <ProjectCoverPage
            page={coverPage}
            cover={coverImage}
            surface="projection"
            zoom={zoom}
          />
        </div>
      </div>
    )
  }
  return (
    <div
      data-testid="projection-intro"
      data-intro-view="readme"
      onClick={swallowAnchor}
      className="h-full w-full overflow-y-auto bg-(--pnds-bg)"
      // Flow text zooms by CSS `zoom` (layout zoom — crisp), the same
      // reason as the name card above.
      style={{ zoom: zoom / 100 }}
    >
      <div className="mx-auto w-full max-w-3xl px-10 py-12 text-(--pnds-text) [&_img]:hidden">
        <HelpMarkdown markdown={markdown} />
      </div>
    </div>
  )
}

/**
 * The content stage — mounted with the FIRST settled content as its
 * baseline (the initializer; no fade, it rides the window reveal). A
 * LATER content change keeps the displayed screen on stage under the
 * themed cover while the swap is pending: the cover's opacity is
 * DERIVED (displayed key ≠ latest key — it flips the moment the content
 * changes and the CSS transition does the fading), a timer lands the
 * swap one fade-length later, and the derived flag flips back to fade
 * the cover OUT. Rapid snapshot sequences restart the timer and
 * collapse onto the newest content; a sequence that ends back on the
 * displayed content releases the cover without a swap.
 */
function ProjectionStage({
  latest,
  projectName,
  zoom,
  monitorZoom,
  onZoomOwnership,
  reloadNonce,
}: {
  latest: ProjectionContent
  projectName: string | null
  /** #131: owned by ProjectionApp so it survives content swaps. */
  zoom: number
  /**
   * #135 (§14): what the MONITOR branch renders with — the App's
   * value, or DEFAULT while the page owns the zoom (the intro always
   * keeps `zoom`: it is App content and ownership never leaves the
   * App there).
   */
  monitorZoom: number
  /** #135 (§14): the monitor navigation's zoom-ownership reports. */
  onZoomOwnership: (ownedByPage: boolean) => void
  reloadNonce: number
}) {
  const { t, i18n } = useTranslation()
  const [readyVenueRun, setReadyVenueRun] = useState<string | null>(null)
  const venue = latest.kind === 'venue' ? latest : null
  const next = venue && venue.venueRun !== readyVenueRun ? venue.intro : latest
  const [displayed, setDisplayed] = useState(next)
  useEffect(() => {
    if (projectionContentKey(displayed) === projectionContentKey(next)) {
      return
    }
    const id = setTimeout(() => setDisplayed(next), MONITOR_REVEAL_FADE_MS)
    return () => clearTimeout(id)
  }, [displayed, next])
  const coverOpaque =
    projectionContentKey(displayed) !== projectionContentKey(next)
  const screen = coverOpaque ? displayed : next
  const venueVisible =
    screen.kind === 'venue' && screen.venueRun === venue?.venueRun
  const backdrop =
    screen.kind === 'venue' ? (venueVisible ? null : screen.intro) : screen

  // The native title describes what the venue screen shows — the
  // project's name while a session is on stage (简介 or monitor, #130),
  // plain on standby — and follows the UI language (t and locale both
  // move on a switch).
  const locale = i18n.resolvedLanguage ?? i18n.language ?? 'en'
  useEffect(() => {
    const title =
      displayed.kind !== 'standby' && projectName
        ? t('projection.windowTitle', { name: projectName })
        : t('projection.windowTitleIdle')
    getCurrentWebviewWindow()
      .setTitle(title)
      .catch(error => {
        logger.warn('Failed to retitle the projection window', { error })
      })
  }, [displayed, projectName, locale, t])

  return (
    <>
      {backdrop?.kind === 'monitor' ? (
        <ProjectionMonitor
          content={backdrop}
          zoom={monitorZoom}
          reloadNonce={reloadNonce}
          onZoomOwnership={onZoomOwnership}
        />
      ) : backdrop?.kind === 'intro' ? (
        /* The 简介 zooms by its OWN mechanisms (see ProjectionIntro) —
           NOT the monitor's inverse-sized transform frame: the cover's
           cq-proportional layout SELF-COMPENSATES such a frame (the
           layout box narrows by 1/z, cq sizes grow by z, the transform
           folds it back — the visual size never moves, only the text
           rasterization blurs; user report), so the intro scales its
           CONTENT BOX instead — real layout, crisp text at every step.
           投影待机 stays unscaled — it is a fixed standby layout. */
        <ProjectionIntro content={backdrop} zoom={zoom} />
      ) : backdrop?.kind === 'standby' ? (
        <ProjectionStandby />
      ) : null}
      {venue && (
        <ProjectionVenue
          key={projectionContentKey(venue)}
          content={venue}
          visible={venueVisible}
          zoom={zoom}
          onReady={setReadyVenueRun}
        />
      )}
      {/* The content cross-fade cover (the StopCover language: fade in
          over the outgoing screen, swap, fade out). */}
      <div
        aria-hidden
        data-testid="projection-swap-cover"
        data-native-page-cover=""
        data-reveal-motion=""
        className={cn(
          'absolute inset-0 z-40 bg-(--pnds-bg)',
          coverOpaque ? 'opacity-100' : 'pointer-events-none opacity-0'
        )}
        style={{ transition: MONITOR_REVEAL_FADE_TRANSITION }}
      />
    </>
  )
}

export function ProjectionApp({
  initialZoom = DEFAULT_MONITOR_ZOOM,
}: {
  /** The remembered zoom (boot-read from preferences); 100 when unset. */
  initialZoom?: number
}) {
  const { i18n } = useTranslation()
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null)
  const [presentation, setPresentation] =
    useState<ProjectionWindowState | null>(null)
  const [restoreFailed, setRestoreFailed] = useState(false)
  const revealRef = useRef(false)

  // Snapshot transport is shared; local state and the first settled
  // restore's #51 reveal belong to this window. A failed restore must
  // still reveal the themed standby, including a rejected IPC promise.
  useEffect(() => {
    const mirror = attachSessionSnapshotMirror({
      onSnapshot: setSnapshot,
      onRestoreSettled: failed => {
        if (failed) setRestoreFailed(true)
        if (revealRef.current) return
        revealRef.current = true
        commands
          .fadeInWindow(PROJECTION_WINDOW_LABEL)
          .then(revealed => {
            if (revealed.status === 'error') {
              logger.warn('The projection window reveal failed', {
                error: revealed.error,
              })
            }
          })
          .catch(error => {
            logger.warn('The projection window reveal failed', { error })
          })
      },
    })
    return () => mirror.dispose()
  }, [])

  useEffect(() => {
    let disposed = false
    const request = () => {
      if (!disposed) void requestProjectionState().catch(() => undefined)
    }
    const listener = onProjectionState(state => {
      if (!disposed) {
        setPresentation(current =>
          current &&
          (current.publisherStartedAt > state.publisherStartedAt ||
            (current.publisherStartedAt === state.publisherStartedAt &&
              current.revision >= state.revision))
            ? current
            : state
        )
      }
    })
    void listener.then(request).catch(() => undefined)
    const visibility = () => {
      if (!document.hidden) void listener.then(request).catch(() => undefined)
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', visibility)
    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', visibility)
      void listener.then(off => off()).catch(() => undefined)
    }
  }, [])

  // Live-follow the main window's language and Appearance theme —
  // same contract as the help center (#56/#68). The i18n instance from
  // useTranslation is the global singleton (stable identity).
  useEffect(() => {
    const offLocale = onProjectionLocale(next => {
      void i18n.changeLanguage(next)
    })
    const offTheme = onProjectionTheme(theme => {
      setColorThemeAttribute(theme)
    })
    return () => {
      offLocale()
      offTheme()
    }
  }, [i18n])

  // #131 + the zoom-memory follow-up: the projection window's OWN zoom
  // and reload nonce. The zoom seeds from the REMEMBERED preference
  // (boot-read by projection-main), applies to the monitor AND the 简介,
  // and every change is reported to the main window (the app's sole
  // preferences writer) so it survives window reopens AND app
  // launches — still independent of the main window's session-store
  // zoom. Actions arrive from the main window's focused-window menu
  // dispatch; the step math is the shared applyZoomAction (§v1.1.1).
  const [zoom, setZoom] = useState(initialZoom)
  const [reloadNonce, setReloadNonce] = useState(0)

  // #135 (§14 handshake): does the CURRENT monitor navigation's page
  // own the zoom? Two shapes on purpose — state (the monitor stage
  // re-renders at 100% when ownership moves to the page) and a ref
  // (the action handler below is []-bound and reads the CURRENT
  // ownership without resubscribing). The remembered `zoom` value
  // itself is never touched by the yield: it waits unchanged for
  // App-owned navigations, and nothing is reported while the page
  // owns the zoom (nothing changes).
  const [pageOwnsZoom, setPageOwnsZoom] = useState(false)
  const pageOwnsZoomRef = useRef(false)
  useEffect(() => {
    pageOwnsZoomRef.current = pageOwnsZoom
  }, [pageOwnsZoom])

  useEffect(() => {
    return onProjectionAction(action => {
      if (action.kind === 'reload-monitor') {
        setReloadNonce(nonce => nonce + 1)
        return
      }
      // #135 (§14): the page declared it owns the zoom for THIS
      // navigation — the dispatched ⌘= family (menu dispatch path
      // included; the menu stays enabled and still fires) is inert
      // for the copy: no value change, no report. The keys belong to
      // the page.
      if (pageOwnsZoomRef.current) return
      setZoom(current => {
        const next = applyZoomAction(current, action.kind)
        if (next !== current) {
          // Report for persistence — best-effort; the value's live
          // authority is this page either way.
          emitProjectionZoom(next).catch(() => {
            // The main window is always alive (it opened this one) — a
            // failed report logs nothing; the next change retries.
          })
        }
        return next
      })
    })
  }, [])

  // `restoreFailed`: the initial fetch answered with an error — a
  // themed standby screen, not an empty window.
  const local =
    snapshot === null
      ? restoreFailed
        ? ({ kind: 'standby' } as const)
        : null
      : projectionContent(
          snapshot,
          presentation?.role === 'host' ? presentation : undefined
        )
  const latest =
    presentation?.role === 'client'
      ? clientProjectionContent(presentation.source, presentation.venueRun)
      : presentation && presentation.role === null
        ? ({ kind: 'standby' } as const)
        : local

  return (
    <div
      data-testid="projection-root"
      className="relative h-screen w-screen overflow-hidden bg-(--pnds-bg)"
    >
      {latest !== null && (
        <ProjectionStage
          key={
            presentation?.role === 'client'
              ? `client:${presentation.source?.key ?? ''}`
              : (presentation?.role ?? 'host')
          }
          latest={latest}
          projectName={
            presentation?.role === 'client'
              ? (presentation.source?.projectName ?? null)
              : (snapshot?.projectName ?? null)
          }
          zoom={zoom}
          // #135 (§14): a page-owned monitor steps the App's frame
          // aside — the page's own zoom starts from an unscaled
          // viewport (a stale remembered scale would compound and
          // corrupt the page's density math); the intro and standby
          // keep `zoom`.
          monitorZoom={pageOwnsZoom ? DEFAULT_MONITOR_ZOOM : zoom}
          onZoomOwnership={setPageOwnsZoom}
          reloadNonce={reloadNonce}
        />
      )}
      {presentation?.invitation && (
        <ProjectionQr invitation={presentation.invitation} />
      )}
    </div>
  )
}
