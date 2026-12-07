import { commands, expectOk, type AppPreferences } from '@/lib/tauri-bindings'
import { logger } from '@/lib/logger'
import { modelProfileKey } from './model-context-settings'

/**
 * THE app-local preferences module (§6.5, §6.6). Every preference write in
 * the app flows through here: a patch applied over the just-loaded state
 * inside one serialized queue. The persisted fields cover the app-side
 * project index (history + folders + names) and the audio/session
 * preferences — none of it ever touches project manifests.
 */

export const SYSTEM_DEFAULT_DEVICE = 'System default'

/** §6.6 default prefill for the external OSC target input. */
export const DEFAULT_OSC_TARGET = '127.0.0.1:3333'

/** Issue #20: the rate an unset sample-rate preference resolves to —
 * mirrors `DEFAULT_SAMPLE_RATE` in Rust. The Audio section's selected
 * value when the user has never chosen. */
export const DEFAULT_SAMPLE_RATE = 48000

/** Issue #21: the fixed list the Audio section offers while the
 * device-capability query is in flight or failed — mirrors
 * `STANDARD_SAMPLE_RATES` in Rust (the backend already degrades to it when
 * enumeration fails or finds nothing). */
export const FALLBACK_SAMPLE_RATES: readonly number[] = [
  44100, 48000, 88200, 96000,
]

/**
 * Preference saves are load-modify-write cycles over one file; overlapping
 * saves would clobber each other's fields. Serialize them so each save
 * reloads the just-written state.
 */
let saveQueue: Promise<unknown> = Promise.resolve()

function enqueueSave(
  update: (prefs: AppPreferences) => AppPreferences
): Promise<boolean> {
  const save = async (): Promise<boolean> => {
    try {
      const prefs = await loadPreferences()
      // The load wrapper already logs this failure. Never build a save
      // from fallback defaults or claim that the patch was persisted.
      if (!prefs) return false
      expectOk(await commands.savePreferences(update(prefs)))
      return true
    } catch (error) {
      // Both backend Result errors and rejected invokes land here.
      // Do not log the patch or preferences: they contain the hub token.
      logger.warn('Failed to save preferences', {
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }
  // Operation failures resolve false; either settlement of the previous
  // task still hands the queue to the next load-modify-write cycle.
  const run = saveQueue.then(save, save)
  saveQueue = run
  return run
}

export async function loadPreferences(): Promise<AppPreferences | null> {
  // #51: the invoke itself can reject (IPC unavailable) — the wrapper's
  // contract is "null on any failure", so callers like AppShell's
  // fire-and-forget mount chain never see an unhandled rejection.
  try {
    const result = await commands.loadPreferences()
    if (result.status === 'error') {
      logger.warn('Failed to load preferences', { error: result.error })
      return null
    }
    return result.data
  } catch (error) {
    logger.warn('Failed to load preferences', { error })
    return null
  }
}

/** The fields `updatePreferences` may patch; the legacy `theme` field
 * stays load-only (reserved for a future system light/dark follow). */
export type PreferencesPatch = Partial<
  Pick<
    AppPreferences,
    | 'language'
    | 'controllerMapping'
    | 'modelService'
    | 'gitName'
    | 'gitEmail'
    | 'assistantMonitorRatio'
    | 'colorTheme'
    | 'hideBottomBarText'
    | 'hiddenBottomBarItems'
    | 'sampleRate'
    | 'outputDevice'
    | 'outputDeviceUid'
    | 'inputDeviceUid'
    | 'recentProjects'
    | 'lastPerformanceRole'
    | 'recentCreationProjects'
    | 'lastCreationParent'
    | 'projectFolders'
    | 'projectDisplayNames'
    | 'projectManifestNames'
    | 'offeredUtilities'
    | 'nodeName'
    | 'hubUrl'
    | 'hubToken'
    | 'hubRooms'
    | 'projectionZoom'
    | 'httpsDomain'
    | 'httpsPort'
    | 'httpsEnabled'
    | 'dnsEnabled'
    | 'lanIp'
  >
>

/** #58: the「Room」dropdown's group numbers — mirrors `validate_hub_rooms`
 * in Rust (the save boundary rejects anything outside this range). */
export const ROOM_GROUPS: readonly number[] = [1, 2, 3]

/** Mirrors the native participation identity limit in UTF-8 bytes. */
export function normalizeNodeName(
  name: string | null | undefined
): string | null {
  const trimmed = name?.trim() ?? ''
  return trimmed &&
    new TextEncoder().encode(trimmed).length <= 160 &&
    !/\p{Cc}/u.test(trimmed)
    ? trimmed
    : null
}

/** #58: the App-global node config is "set" only when all three fields
 * hold non-blank values — the completeness the「设置节点」gate checks
 * (connectivity is never checked, only completeness). Mirrors
 * `resolve_hub_injection` in Rust. */
export function isNodeConfigComplete(
  nodeName: string | null | undefined,
  hubUrl: string | null | undefined,
  hubToken: string | null | undefined
): boolean {
  return Boolean(nodeName?.trim() && hubUrl?.trim() && hubToken?.trim())
}

/**
 * The one way preference fields are written. The map fields
 * (`projectDisplayNames`, `projectManifestNames`, `projectFolders`) are
 * whole-value commits: the project store holds the live maps and passes
 * the state it just committed, so a whole-map write cannot lose an update.
 * Resolves true only after a successful save; false on any load/save
 * failure (logged here). Safe to fire-and-forget; no automatic rollback.
 */
export async function updatePreferences(
  patch: PreferencesPatch
): Promise<boolean> {
  return enqueueSave(prefs => ({ ...prefs, ...patch }))
}

/** The Host loads preferences when it starts a session. Wait for queued device
 * edits before sending the start command. */
export async function waitForPreferenceWrites(): Promise<void> {
  await saveQueue
}

/** Merge a model's public profile inside the existing serialized writer. */
export async function updateModelService(
  config: NonNullable<AppPreferences['modelService']> | null
): Promise<boolean> {
  return enqueueSave(prefs => ({
    ...prefs,
    modelService: config,
    modelContextProfiles: [
      ...(prefs.modelContextProfiles ?? []).filter(
        profile =>
          modelProfileKey(profile) !==
          (config
            ? modelProfileKey(config)
            : prefs.modelService
              ? modelProfileKey(prefs.modelService)
              : '')
      ),
      ...(config ? [config] : []),
    ],
  }))
}

/**
 * §6.6: per-project OSC targets merge key-by-key inside the queue — no
 * store mirrors this map, so a whole-map write could clobber a concurrent
 * project's target. Same true/false completion contract as field patches.
 */
export async function updateOscTarget(
  projectId: string,
  target: string
): Promise<boolean> {
  return enqueueSave(prefs => ({
    ...prefs,
    oscTargets: { ...prefs.oscTargets, [projectId]: target },
  }))
}

/** §6.6 validation, mirroring the Rust rule: `host:port`, port 1-65535. */
export function isValidOscTarget(target: string): boolean {
  const idx = target.lastIndexOf(':')
  if (idx <= 0) return false
  const host = target.slice(0, idx)
  const port = Number(target.slice(idx + 1))
  return (
    host.trim().length > 0 &&
    !/\s/.test(host) &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  )
}
