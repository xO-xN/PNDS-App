import { create } from 'zustand'
import { DEFAULT_SAMPLE_RATE } from '@/lib/preferences'
// Type-only: a runtime import here would cycle (color-theme imports this
// store for applyColorThemeSetting), and the cycle evaluates this module
// while color-theme's constants are still uninitialized.
import type { ColorTheme } from '@/lib/color-theme'

/** The sections of the settings panel (spec issue #12, single-page scroll
 * layout; issue #21 added Audio, #58 added Node; v1.4.0 folded the #38
 * Appearance section into General — the theme row lives there now). The
 * Projects history section (#15) was removed after user review — history
 * management lives in the sidebar alone. */
export type SettingsSection =
  | 'general'
  | 'modelService'
  | 'git'
  | 'github'
  | 'audio'
  | 'node'
  | 'access'
  | 'controllerMapping'
  | 'https'
  | 'dns'
  | 'ports'
  | 'developer'
  | 'about'

/** Language choices in the General section. 'system' follows the OS locale
 * and corresponds to `preferences.language === null` on disk. */
export type LanguageSetting = 'en' | 'zh-CN' | 'system'

interface SettingsState {
  /** v1.2.0 (issue #13): the in-app settings panel is open (⌘, / menu). */
  settingsOpen: boolean
  /** Section to reveal when the panel opens (the About menu item routes
   * here instead of the retired native About dialog). */
  focusSection: SettingsSection | null
  /** Reapply explicit navigation to the same destination after a disclosure is closed. */
  focusRevision: number
  /** Current General-section language selection, seeded once at app
   * startup from preferences (App.tsx) and set optimistically on change. */
  languageSetting: LanguageSetting
  /** Issue #38 (v1.2.3): the color theme — seeded once at app startup
   * from preferences (App.tsx, which also applies it to the root node)
   * and set optimistically on change. Lived in its own Appearance section
   * until v1.4.0 folded the row into General. */
  colorThemeSetting: ColorTheme
  hideBottomBarText: boolean
  /** Optional bottom bar controls hidden on this device. */
  hiddenBottomBarItems: string[]
  /** Issue #21: the effective sample rate shown in the Audio section —
   * the saved preference, or 48000 when unset. Seeded once at app startup
   * from the same preferences read as the language, then updated
   * optimistically on change. */
  sampleRateSetting: number
  inputDeviceUid: string | null
  outputDeviceUid: string | null
  /** App-wide saved PNDS node name, or '' until naming is complete.
   * Startup restores it and successful preference saves publish edits. */
  nodeNameSetting: string
  /** #58: the telematic hub's full URL ('' = never set). See
   * `nodeNameSetting`. */
  hubUrlSetting: string
  /** #58: the hub access token ('' = never set). Stored as its own field
   * in preferences, masked in the UI, never concatenated into the URL. */
  hubTokenSetting: string
  /** #58: telematic room group per project manifest id (the「Room」
   * dropdown's persisted choice). Absent entry = group 1; entries are
   * written by the dropdown and never reset (ADR-0004). */
  hubRooms: Record<string, number>
  /** #58: this machine's hostname — the node-name input's placeholder
   * hint (the operator names nodes after machines). Read once at startup
   * via the OS plugin; '' when unavailable. */
  hostnameHint: string
  /** #139: the trusted-HTTPS entry's domain, in-edit ('' = never set).
   * Seeded once at app startup from preferences like the node trio;
   * commits on blur through the serialized preferences queue. */
  httpsDomainSetting: string
  /** #139: the entry's port, in-edit as text ('' = never set). Commits
   * on blur; invalid values are held back from the save queue. */
  httpsPortSetting: string
  /** #140: the operator's entry switch — activates the trusted-HTTPS
   * gateway for starts of projects declaring supportsPerformerUrl.
   * Seeded from preferences like the domain/port; applies at the next
   * start, never a running session. */
  httpsEnabledSetting: boolean
  /** #174: the operator's DNS-service switch — activates the background
   * LAN-DNS daemon (ordinary forwarding + performance mappings). The
   * settings section drives the real registration through the dns
   * service commands; this flag mirrors the operator's intent. */
  dnsEnabledSetting: boolean
  openSettings: (section?: SettingsSection) => void
  closeSettings: () => void
  toggleSettings: () => void
  setLanguageSetting: (setting: LanguageSetting) => void
  setColorThemeSetting: (theme: ColorTheme) => void
  setHideBottomBarText: (hide: boolean) => void
  setHiddenBottomBarItems: (items: string[]) => void
  setSampleRateSetting: (rate: number) => void
  setInputDeviceUid: (uid: string | null) => void
  setOutputDeviceUid: (uid: string | null) => void
  setNodeNameSetting: (name: string) => void
  setHubUrlSetting: (url: string) => void
  setHubTokenSetting: (token: string) => void
  setHubRooms: (rooms: Record<string, number>) => void
  setHostnameHint: (hostname: string) => void
  setHttpsDomainSetting: (domain: string) => void
  setHttpsPortSetting: (port: string) => void
  setHttpsEnabledSetting: (enabled: boolean) => void
  setDnsEnabledSetting: (enabled: boolean) => void
}

export const useSettingsStore = create<SettingsState>()(set => ({
  settingsOpen: false,
  focusSection: null,
  focusRevision: 0,
  languageSetting: 'system',
  // Mirrors DEFAULT_COLOR_THEME in lib/color-theme (see the import note).
  colorThemeSetting: 'pond',
  hideBottomBarText: false,
  hiddenBottomBarItems: [],
  sampleRateSetting: DEFAULT_SAMPLE_RATE,
  inputDeviceUid: null,
  outputDeviceUid: null,
  nodeNameSetting: '',
  hubUrlSetting: '',
  hubTokenSetting: '',
  hubRooms: {},
  hostnameHint: '',
  httpsDomainSetting: '',
  httpsPortSetting: '',
  httpsEnabledSetting: false,
  dnsEnabledSetting: false,

  openSettings: section =>
    set(state => ({
      settingsOpen: true,
      focusSection: section ?? null,
      focusRevision: state.focusRevision + 1,
    })),

  closeSettings: () => set({ settingsOpen: false, focusSection: null }),

  toggleSettings: () =>
    set(state =>
      state.settingsOpen
        ? { settingsOpen: false, focusSection: null }
        : { settingsOpen: true, focusSection: null }
    ),

  setLanguageSetting: languageSetting => set({ languageSetting }),

  setColorThemeSetting: colorThemeSetting => set({ colorThemeSetting }),

  setHideBottomBarText: hideBottomBarText => set({ hideBottomBarText }),

  setHiddenBottomBarItems: hiddenBottomBarItems =>
    set({ hiddenBottomBarItems }),

  setSampleRateSetting: sampleRateSetting => set({ sampleRateSetting }),
  setInputDeviceUid: inputDeviceUid => set({ inputDeviceUid }),
  setOutputDeviceUid: outputDeviceUid => set({ outputDeviceUid }),

  setNodeNameSetting: nodeNameSetting => set({ nodeNameSetting }),

  setHubUrlSetting: hubUrlSetting => set({ hubUrlSetting }),

  setHubTokenSetting: hubTokenSetting => set({ hubTokenSetting }),

  setHubRooms: hubRooms => set({ hubRooms }),

  setHostnameHint: hostnameHint => set({ hostnameHint }),

  setHttpsDomainSetting: httpsDomainSetting => set({ httpsDomainSetting }),

  setHttpsPortSetting: httpsPortSetting => set({ httpsPortSetting }),

  setHttpsEnabledSetting: httpsEnabledSetting => set({ httpsEnabledSetting }),

  setDnsEnabledSetting: dnsEnabledSetting => set({ dnsEnabledSetting }),
}))

/**
 * v1.3.0 (#49): render-safe read of the live color theme, for values
 * snapshotted at navigation time (the monitor URL's `?theme=` first
 * frame parameter). Referencing `useSettingsStore.getState()` directly
 * during render trips the react-compiler hook-reference rule, so this
 * plain accessor is the blessed shape for that pattern.
 */
export function currentColorThemeSetting(): ColorTheme {
  return useSettingsStore.getState().colorThemeSetting
}
