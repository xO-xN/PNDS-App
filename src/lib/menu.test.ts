import { beforeEach as beforeHostTest } from 'vitest'
import { usePerformanceRoleStore } from '@/store/performance-role-store'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { emitTo } from '@tauri-apps/api/event'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { MenuItem } from '@tauri-apps/api/menu'
import type * as WindowApi from '@tauri-apps/api/window'
import i18n from '@/i18n/config'
import { commands } from '@/lib/tauri-bindings'
import type { Manifest } from '@/lib/tauri-bindings'
import { useProjectStore } from '@/store/project-store'
import { useProjectionStore } from '@/store/projection-store'
import { useSessionStore } from '@/store/session-store'
import { useSettingsStore } from '@/store/settings-store'
import { useCreationStore } from '@/store/creation-store'
import { useCreationTestStore } from '@/store/creation-test-store'
import { useWindowStore } from '@/store/window-store'
import { useClientParticipationStore } from '@/store/client-participation-store'
import { onPerformanceCloseRequest } from './performance-selection'
import { buildAppMenu, setupMenuStateListener } from './menu'
// Existing workflows run after an explicit Host choice and node naming.
beforeHostTest(() => {
  usePerformanceRoleStore.getState().selectRole('host')
  useSettingsStore.setState({ nodeNameSetting: 'Test Host' })
})

vi.mock('@tauri-apps/api/window', async importOriginal => ({
  ...(await importOriginal<typeof WindowApi>()),
  getCurrentWindow: vi.fn(() => ({
    onFocusChanged: vi.fn().mockResolvedValue(() => undefined),
  })),
}))

/**
 * v1.2.0 (issue #13): the menu is built from JS for i18n — these tests pin
 * its structure and actions with the Tauri menu API mocked out: Settings…
 * ⌘, and Add Project… ⌘O exist and work, About routes to the settings
 * panel, Window > Zoom is gone, and the predefined Edit items stay.
 */

interface MenuItemConfig {
  id?: string
  text?: string
  accelerator?: string
  enabled?: boolean
  action?: () => void
}

interface PredefinedItemConfig {
  item: string
  text?: string
}

interface SubmenuConfig {
  text: string
  items: unknown[]
}

interface MenuInstance {
  setAsAppMenu: ReturnType<typeof vi.fn>
}

const captured = vi.hoisted(() => ({
  menuItems: [] as MenuItemConfig[],
  predefinedItems: [] as PredefinedItemConfig[],
  submenus: [] as SubmenuConfig[],
  menuInstances: [] as MenuInstance[],
}))

vi.mock('@tauri-apps/api/menu', () => ({
  Menu: {
    new: vi.fn(async () => {
      const instance: MenuInstance = {
        setAsAppMenu: vi.fn(async () => undefined),
      }
      captured.menuInstances.push(instance)
      return instance
    }),
  },
  Submenu: {
    new: vi.fn(async (config: SubmenuConfig) => {
      captured.submenus.push(config)
      return config
    }),
  },
  MenuItem: {
    new: vi.fn(async (config: MenuItemConfig) => {
      captured.menuItems.push(config)
      return config
    }),
  },
  PredefinedMenuItem: {
    new: vi.fn(async (config: PredefinedItemConfig) => {
      captured.predefinedItems.push(config)
      return config
    }),
  },
}))

const promptOpenProject = vi.hoisted(() => vi.fn())
vi.mock('@/lib/open-project', () => ({
  promptOpenProject,
  openProject: vi.fn(),
  confirmTrustAndOpen: vi.fn(),
  runPreflight: vi.fn(),
  stopAndReset: vi.fn(),
}))

const notificationsMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  flow: {
    step: vi.fn(),
    succeed: vi.fn(),
    fail: vi.fn(),
    message: vi.fn(),
    warn: vi.fn(),
    dismiss: vi.fn(),
  },
}))
vi.mock('@/lib/notifications', () => ({ notifications: notificationsMock }))

const helpWindowMock = vi.hoisted(() => ({
  openHelpWindow: vi.fn().mockResolvedValue(undefined),
  closeHelpWindow: vi.fn().mockResolvedValue(undefined),
  HELP_WINDOW_LABEL: 'help',
}))
vi.mock('@/lib/help-window', () => helpWindowMock)

const projectionWindowMock = vi.hoisted(() => ({
  openProjectionWindow: vi.fn().mockResolvedValue(undefined),
  closeProjectionWindow: vi.fn().mockResolvedValue(undefined),
  toggleProjectionFullscreen: vi.fn().mockResolvedValue(undefined),
  toggleProjectionGate: vi.fn(),
  PROJECTION_WINDOW_LABEL: 'projection',
}))
vi.mock('@/lib/projection-window', () => projectionWindowMock)

/** Custom items by id, asserting presence so callers stay non-null. With
 * store-driven rebuilds the captures hold several builds' items — the
 * LATEST build's entry is the live one. */
function item(id: string): MenuItemConfig {
  const found = [...captured.menuItems].reverse().find(i => i.id === id)
  if (!found) throw new Error(`menu item "${id}" not built`)
  return found
}

function submenuItems(text: string): unknown[] {
  const submenu = [...captured.submenus].reverse().find(s => s.text === text)
  if (!submenu) throw new Error(`submenu "${text}" not built`)
  return submenu.items
}

/** The predefined items that ended up inside a given submenu. */
function predefinedIn(text: string): string[] {
  const items = new Set(submenuItems(text))
  return captured.predefinedItems
    .filter(p => items.has(p as unknown))
    .map(p => p.item)
}

beforeEach(async () => {
  captured.menuItems.length = 0
  captured.predefinedItems.length = 0
  captured.submenus.length = 0
  captured.menuInstances.length = 0
  promptOpenProject.mockClear()
  vi.mocked(writeText).mockClear()
  notificationsMock.success.mockClear()
  useSettingsStore.setState({
    settingsOpen: false,
    focusSection: null,
    languageSetting: 'system',
  })
  await buildAppMenu()
})

describe('buildAppMenu (v1.2.0 issue #13)', () => {
  it('adds a Settings… ⌘, item that toggles the settings panel', () => {
    const settings = item('settings')
    expect(settings.text).toBe('Settings…')
    expect(settings.accelerator).toBe('Cmd+Comma')

    settings.action?.()
    expect(useSettingsStore.getState().settingsOpen).toBe(true)
    settings.action?.()
    expect(useSettingsStore.getState().settingsOpen).toBe(false)
  })

  it('routes About to the settings panel About section (native dialog retired)', () => {
    item('about').action?.()
    const state = useSettingsStore.getState()
    expect(state.settingsOpen).toBe(true)
    expect(state.focusSection).toBe('about')
  })

  it('adds File > Add Project… ⌘O opening the folder picker directly', () => {
    const addProject = item('add-project')
    expect(addProject.text).toBe('Add Project…')
    expect(addProject.accelerator).toBe('Cmd+O')
    expect(submenuItems('File')).toContain(addProject)

    addProject.action?.()
    expect(promptOpenProject).toHaveBeenCalledTimes(1)
  })

  it('keeps the custom ⌘W close-window item in File', () => {
    const closeWindow = item('close-window')
    expect(closeWindow.accelerator).toBe('Cmd+W')
    expect(submenuItems('File')).toContain(closeWindow)
  })

  it('routes each ⌘W to the performance button while a session runs', async () => {
    useSessionStore.setState({ sessionStatus: 'ready' })
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    vi.mocked(commands.closeWindowWithFade).mockClear()
    const request = vi.fn()
    const off = onPerformanceCloseRequest({
      request,
      isArmed: () => false,
      confirm: vi.fn(),
    })
    try {
      item('close-window').action?.()
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      item('close-window').action?.()
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))

      expect(commands.closeWindowWithFade).not.toHaveBeenCalled()
    } finally {
      off()
      useSessionStore.setState({ sessionStatus: 'idle' })
    }
  })

  it('⌘W keeps closing the window on the start page', async () => {
    useSessionStore.setState({ sessionStatus: 'idle' })

    item('close-window').action?.()

    await vi.waitFor(() =>
      expect(commands.closeWindowWithFade).toHaveBeenCalled()
    )
  })

  it('removes the dead Window > Zoom item but keeps ⌃⌘F fullscreen', () => {
    expect(
      captured.predefinedItems.filter(p => p.item === 'Maximize')
    ).toHaveLength(0)

    const fullscreen = item('toggle-fullscreen')
    expect(submenuItems('Window')).toContain(item('reload-monitor'))
    expect(submenuItems('View')).not.toContain(item('reload-monitor'))
    expect(fullscreen.accelerator).toBe('Ctrl+Cmd+F')
    expect(submenuItems('Window')).toContain(fullscreen)
  })

  it('keeps the six predefined Edit text items (⌘C/⌘V/⌘A in inputs)', () => {
    expect(predefinedIn('Edit')).toEqual(
      expect.arrayContaining([
        'Undo',
        'Redo',
        'Cut',
        'Copy',
        'Paste',
        'SelectAll',
      ])
    )
  })

  it('keeps the Hide series and custom ⌘Q in the app menu', () => {
    const appMenu = submenuItems('PNDS')
    for (const id of ['about', 'settings', 'check-updates', 'quit-app']) {
      expect(appMenu).toContain(item(id))
    }
    expect(predefinedIn('PNDS')).toEqual(
      expect.arrayContaining(['Hide', 'HideOthers', 'ShowAll'])
    )
    expect(item('quit-app').accelerator).toBe('Cmd+Q')
  })
})

describe('buildAppMenu mute item (v1.2.2, #30 feedback)', () => {
  it('claims ⌘M from the system hide and routes the shared mute entry', () => {
    const mute = item('mute-toggle')
    expect(mute.accelerator).toBe('Cmd+M')
    expect(mute.text).toBe('Mute / Unmute')
    expect(submenuItems('View')).toContain(mute)

    // The action is the shared volume-control toggle: gated to live
    // internal sessions, forwarding 0/restore to the synth.
    useSessionStore.setState({
      sessionStatus: 'ready',
      audioMode: 'internal',
      channelPlan: {
        projectChannels: 16,
        deviceChannels: 4,
        bridgedChannels: 4,
        privateBusStart: 4,
      },
      volume: 70,
      muted: false,
      prevVolume: 0,
    })
    mute.action?.()
    expect(useSessionStore.getState()).toMatchObject({
      volume: 0,
      muted: true,
      prevVolume: 70,
    })
    expect(commands.setMasterVolume).toHaveBeenLastCalledWith(0)

    mute.action?.()
    expect(useSessionStore.getState().volume).toBe(70)
    expect(commands.setMasterVolume).toHaveBeenLastCalledWith(70)

    // Outside a live internal session the accelerator is a silent no-op.
    useSessionStore.setState({ sessionStatus: 'idle', volume: 70 })
    vi.mocked(commands.setMasterVolume).mockClear()
    mute.action?.()
    expect(useSessionStore.getState().muted).toBe(false)
    expect(commands.setMasterVolume).not.toHaveBeenCalled()
    useSessionStore.getState().resetSession()
  })
})

describe('buildAppMenu address segment (v1.3.0, #52)', () => {
  /** Ports away from the 6868/6869 contract defaults — assertions then
   * prove the addresses come from the selected manifest, not a fallback. */
  const addressManifest: Manifest = {
    schemaVersion: 1,
    id: 'demo',
    name: 'Demo Score',
    version: '1.0.0',
    description: null,
    scoreServer: {
      entry: 'server.js',
      workingDirectory: '.',
      performerPort: 7000,
      monitorPort: 7001,
    },
    audio: {
      defaultMode: 'internal',
      supportedModes: ['internal'],
      synthdefs: [],
      scsynth: { sampleRate: 48000, blockSize: 64, audioBusChannels: 128 },
      standaloneTarget: null,
    },
  }

  function selectProject(): void {
    useProjectStore.setState({
      currentProject: { path: '/tmp/demo', manifest: addressManifest },
    })
    useSessionStore.setState({ lanIp: '192.168.1.42' })
  }

  afterEach(() => {
    useProjectStore.setState({ currentProject: null })
    useSessionStore.getState().resetSession()
  })

  it('shows both full addresses for a selected project and copies them on click', async () => {
    selectProject()
    await buildAppMenu()

    const performer = item('performer-address')
    const conductor = item('conductor-address')
    expect(performer.text).toBe('Performer — http://192.168.1.42:7000/')
    expect(conductor.text).toBe('Conductor — http://192.168.1.42:7001/')
    expect(performer.enabled).toBe(true)
    expect(conductor.enabled).toBe(true)
    const windowItems = submenuItems('Window')
    expect(windowItems).toContain(performer)
    expect(windowItems).toContain(conductor)

    performer.action?.()
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('http://192.168.1.42:7000/')
    )
    conductor.action?.()
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('http://192.168.1.42:7001/')
    )
    expect(notificationsMock.success).toHaveBeenCalledWith(
      'Address copied',
      'http://192.168.1.42:7000/'
    )
  })

  it('disables Host menu entries for a Client and rejects actions retained from the Host menu', async () => {
    selectProject()
    useCreationStore.setState({ active: false, modePhase: 'idle' })
    useSessionStore.setState({
      sessionStatus: 'ready',
      audioMode: 'internal',
      monitorZoom: 100,
    })
    useProjectionStore.setState({ windowExists: true })
    await buildAppMenu()
    const hostOnly = [
      'add-project',
      'rename-project',
      'select-previous-project',
      'select-next-project',
      'load-selected-project',
      'zoom-in',
      'zoom-out',
      'actual-size',
      'mute-toggle',
      'reload-monitor',
      'performer-address',
      'conductor-address',
      'projection-start',
    ]
    const previousActions = hostOnly.map(id => item(id).action)
    const reload = useSessionStore.getState().monitorReloadNonce
    promptOpenProject.mockClear()
    vi.mocked(commands.setMasterVolume).mockClear()
    vi.mocked(commands.startProject).mockClear()
    vi.mocked(writeText).mockClear()
    vi.mocked(emitTo).mockClear()
    projectionWindowMock.toggleProjectionGate.mockClear()
    usePerformanceRoleStore.getState().selectRole('client')
    for (const action of previousActions) action?.()
    await buildAppMenu()
    for (const id of hostOnly) expect(item(id).enabled, id).toBe(false)
    expect(promptOpenProject).not.toHaveBeenCalled()
    expect(commands.setMasterVolume).not.toHaveBeenCalled()
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    expect(emitTo).not.toHaveBeenCalled()
    expect(projectionWindowMock.toggleProjectionGate).not.toHaveBeenCalled()
    expect(useSessionStore.getState().monitorZoom).toBe(100)
    expect(useSessionStore.getState().monitorReloadNonce).toBe(reload)
    expect(item('settings').enabled).not.toBe(false)
    expect(item('toggle-fullscreen').enabled).not.toBe(false)
  })

  it("the performer item is the entry URL while the session's entry is active (#140)", async () => {
    selectProject()
    // The running session is the selected project and its entry is live.
    useSessionStore.setState({
      sessionHostAddress: '192.168.1.42',
      sessionProjectPath: '/tmp/demo',
      sessionStatus: 'ready',
      httpsEntry: {
        status: 'ready',
        url: 'https://show.example.org:8443/',
        error: null,
      },
    })
    await buildAppMenu()

    const performer = item('performer-address')
    const conductor = item('conductor-address')
    expect(performer.text).toBe('Performer — https://show.example.org:8443/')
    // The conductor item stays the internal HTTP monitor origin.
    expect(conductor.text).toBe('Conductor — http://192.168.1.42:7001/')
    performer.action?.()
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('https://show.example.org:8443/')
    )
  })

  it('a roaming selection over a live entry keeps its own HTTP derivation (#140)', async () => {
    selectProject()
    useSessionStore.setState({
      sessionHostAddress: '192.168.1.42',
      sessionProjectPath: '/elsewhere',
      sessionStatus: 'ready',
      httpsEntry: {
        status: 'ready',
        url: 'https://show.example.org:8443/',
        error: null,
      },
    })
    await buildAppMenu()

    const performer = item('performer-address')
    expect(performer.text).toBe('Performer — http://192.168.1.42:7000/')
  })

  it('disables the items to bare labels with no selected project', async () => {
    useProjectStore.setState({ currentProject: null })
    useSessionStore.setState({ lanIp: null })
    await buildAppMenu()

    const performer = item('performer-address')
    const conductor = item('conductor-address')
    expect(performer.text).toBe('Performer')
    expect(conductor.text).toBe('Conductor')
    expect(performer.enabled).toBe(false)
    expect(conductor.enabled).toBe(false)

    performer.action?.()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('keeps the items disabled until a LAN address is chosen', async () => {
    useProjectStore.setState({
      currentProject: { path: '/tmp/demo', manifest: addressManifest },
    })
    useSessionStore.setState({ lanIp: null })
    await buildAppMenu()

    const performer = item('performer-address')
    expect(performer.text).toBe('Performer')
    expect(performer.enabled).toBe(false)
  })

  it('shows the manifest-declared performer address instead of the LAN IP (#62)', async () => {
    selectProject()
    useProjectStore.setState({
      currentProject: {
        path: '/tmp/demo',
        manifest: { ...addressManifest, performerAddress: 'mywork.local' },
      },
    })
    await buildAppMenu()

    expect(item('performer-address').text).toBe(
      'Performer — http://mywork.local:7000/'
    )
    expect(item('conductor-address').text).toBe(
      'Conductor — http://mywork.local:7001/'
    )
  })

  it('prefers the running session injected address over any derivation (#62)', async () => {
    selectProject()
    // A live session running the SELECTED project reports the address
    // Rust actually injected — the snapshot mirror outranks both the
    // manifest declaration and the LAN selection.
    useSessionStore.setState({
      sessionProjectPath: '/tmp/demo',
      sessionHostAddress: 'stage.example.org',
    })
    await buildAppMenu()

    expect(item('performer-address').text).toBe(
      'Performer — http://stage.example.org:7000/'
    )
    expect(item('conductor-address').text).toBe(
      'Conductor — http://stage.example.org:7001/'
    )
  })

  it("never mixes the session address with a roaming selection's ports (#62)", async () => {
    selectProject()
    // The session runs ANOTHER project while /tmp/demo is selected: the
    // session's address must not pair with the selection's ports — the
    // items describe the selection alone.
    useSessionStore.setState({
      sessionProjectPath: '/tmp/other-work',
      sessionHostAddress: 'stage.example.org',
    })
    await buildAppMenu()

    expect(item('performer-address').text).toBe(
      'Performer — http://192.168.1.42:7000/'
    )
    expect(item('conductor-address').text).toBe(
      'Conductor — http://192.168.1.42:7001/'
    )
  })

  it('follows the LAN choice into the rebuilt addresses', async () => {
    selectProject()
    useSessionStore.getState().setLanIp('10.0.0.7')
    await buildAppMenu()

    expect(item('performer-address').text).toBe(
      'Performer — http://10.0.0.7:7000/'
    )
    expect(item('conductor-address').text).toBe(
      'Conductor — http://10.0.0.7:7001/'
    )
  })

  it('localizes the segment labels with the app language', async () => {
    selectProject()
    try {
      await i18n.changeLanguage('zh-CN')
      await buildAppMenu()

      expect(item('performer-address').text).toBe(
        '演奏者 — http://192.168.1.42:7000/'
      )
      expect(item('conductor-address').text).toBe(
        '指挥 — http://192.168.1.42:7001/'
      )
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('rebuilds via the store listener on selection/LAN changes, not on session noise', async () => {
    const unsubscribe = setupMenuStateListener()
    try {
      useSessionStore.getState().setLanIp('192.168.1.42')
      await vi.waitFor(() =>
        expect(item('performer-address').text).toBe('Performer')
      )

      useProjectStore.setState({
        currentProject: { path: '/tmp/demo', manifest: addressManifest },
      })
      await vi.waitFor(() =>
        expect(item('performer-address').text).toBe(
          'Performer — http://192.168.1.42:7000/'
        )
      )

      useSessionStore.getState().setLanIp('10.0.0.7')
      await vi.waitFor(() =>
        expect(item('performer-address').text).toBe(
          'Performer — http://10.0.0.7:7000/'
        )
      )

      // Unrelated session churn (volume, health snapshots) must not
      // rebuild: the item keeps the LAN-derived address above.
      useSessionStore.getState().setVolume(33)
      useSessionStore.getState().setStartupStage(3)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(item('performer-address').text).toBe(
        'Performer — http://10.0.0.7:7000/'
      )
    } finally {
      unsubscribe()
    }
  })

  it('never lets a superseded rebuild install its stale menu (last write wins)', async () => {
    selectProject()

    // Build A's first menu item resolves on a macrotask; build B, started
    // right after with all-immediate awaits, overtakes it and installs
    // first — A must then install nothing (its addresses are stale).
    const originalItemNew = vi.mocked(MenuItem.new).getMockImplementation()
    vi.mocked(MenuItem.new).mockImplementationOnce(async opts => {
      await new Promise(resolve => setTimeout(resolve, 20))
      if (!originalItemNew) throw new Error('MenuItem.new base mock missing')
      return originalItemNew(opts)
    })

    const [buildA, buildB] = [buildAppMenu(), buildAppMenu()]
    await Promise.all([buildA, buildB])

    // B finished first, so its Menu instance was captured first; A's
    // late instance must never install over it.
    const [installedB, supersededA] = captured.menuInstances.slice(-2)
    if (!installedB || !supersededA) {
      throw new Error('expected two menu instances from the two builds')
    }
    expect(installedB.setAsAppMenu).toHaveBeenCalledTimes(1)
    expect(supersededA.setAsAppMenu).not.toHaveBeenCalled()
  })
})

/**
 * v1.3.0 (#56): the Help menu — a top-level submenu after Window (the
 * macOS Help position) with the ⌘? search entry and the three document
 * entries, plus the ⌘W dispatch that must act on the FRONT window once
 * a second window (the help center) exists.
 */
describe('buildAppMenu help menu (v1.3.0, #56)', () => {
  it('adds the Help submenu last with the search entry and three documents', () => {
    expect(captured.submenus.map(s => s.text).slice(-2)).toEqual([
      'Window',
      'Help',
    ])

    // ⇧⌘/ is the physical chord behind ⌘? — one accelerator claims both.
    expect(item('help-search')).toMatchObject({
      text: 'Search Help',
      accelerator: 'Cmd+Shift+Slash',
    })
    expect(item('help-tutorial').text).toBe('User Tutorial')
    expect(item('help-creator-guide').text).toBe('Creator Guide')
    expect(item('help-reference').text).toBe('Reference Manual')
    expect(predefinedIn('Help')).toContain('Separator')
  })

  it('localizes the Help menu with the app language', async () => {
    try {
      await i18n.changeLanguage('zh-CN')
      await buildAppMenu()

      expect([...captured.submenus].reverse()[0]?.text).toBe('帮助')
      expect(item('help-search').text).toBe('搜索帮助')
      expect(item('help-tutorial').text).toBe('使用教程')
      expect(item('help-creator-guide').text).toBe('创作指南')
      expect(item('help-reference').text).toBe('参考手册')
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('opens the help center on the right target from each entry', () => {
    item('help-search').action?.()
    item('help-tutorial').action?.()
    item('help-creator-guide').action?.()
    item('help-reference').action?.()

    expect(helpWindowMock.openHelpWindow).toHaveBeenNthCalledWith(1, {
      kind: 'search',
    })
    expect(helpWindowMock.openHelpWindow).toHaveBeenNthCalledWith(2, {
      kind: 'doc',
      docId: 'app-tutorial',
    })
    expect(helpWindowMock.openHelpWindow).toHaveBeenNthCalledWith(3, {
      kind: 'doc',
      docId: 'template-guide',
    })
    expect(helpWindowMock.openHelpWindow).toHaveBeenNthCalledWith(4, {
      kind: 'doc',
      docId: 'reference-readme',
    })
  })

  it('routes ⌘W to the focused window', async () => {
    // The help center is front: ⌘W closes it, never the main flow.
    vi.mocked(commands.closeWindowWithFade).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'help',
    })
    item('close-window').action?.()
    await vi.waitFor(() =>
      expect(helpWindowMock.closeHelpWindow).toHaveBeenCalledTimes(1)
    )
    expect(commands.closeWindowWithFade).not.toHaveBeenCalled()

    // v1.5.0 (#129): the projection window front: a plain destroy — the
    // session confirm never pops behind the venue screen's back.
    vi.mocked(commands.closeWindowWithFade).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'projection',
    })
    useSessionStore.setState({ sessionStatus: 'ready' })
    item('close-window').action?.()
    await vi.waitFor(() =>
      expect(projectionWindowMock.closeProjectionWindow).toHaveBeenCalledTimes(
        1
      )
    )
    expect(commands.closeWindowWithFade).not.toHaveBeenCalled()
    useSessionStore.setState({ sessionStatus: 'idle' })

    vi.mocked(commands.closeCreationConsole).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'creation-console',
    })
    item('close-window').action?.()
    await vi.waitFor(() =>
      expect(commands.closeCreationConsole).toHaveBeenCalledOnce()
    )
    expect(commands.closeWindowWithFade).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()

    // The main window is front: the existing close flow runs.
    helpWindowMock.closeHelpWindow.mockClear()
    vi.mocked(commands.closeWindowWithFade).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    item('close-window').action?.()
    await vi.waitFor(() =>
      expect(commands.closeWindowWithFade).toHaveBeenCalledTimes(1)
    )
    expect(helpWindowMock.closeHelpWindow).not.toHaveBeenCalled()
  })

  it('routes both ⌘W presses for a retained Client score to the performance button', async () => {
    const previous = useClientParticipationStore.getState().snapshot
    vi.mocked(commands.closeWindowWithFade).mockClear()
    vi.mocked(commands.leaveClientPerformance).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    usePerformanceRoleStore.getState().selectRole('client')
    useClientParticipationStore.setState({
      snapshot: {
        ...previous,
        phase: 'changed',
        pageUrl: 'http://127.0.0.1:51000/',
      },
    })
    const request = vi.fn()
    const off = onPerformanceCloseRequest({
      request,
      isArmed: () => false,
      confirm: vi.fn(),
    })
    try {
      item('close-window').action?.()
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
      item('close-window').action?.()
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))

      expect(commands.leaveClientPerformance).not.toHaveBeenCalled()
      expect(commands.closeWindowWithFade).not.toHaveBeenCalled()
    } finally {
      off()
      useClientParticipationStore.setState({ snapshot: previous })
      usePerformanceRoleStore.getState().selectRole('host')
    }
  })

  it('labels and gates the ⌘⏎ projection gate entry with the window and the session', async () => {
    useProjectionStore.setState({ windowExists: true })
    useSessionStore.setState({
      sessionStatus: 'ready',
      projectionStarted: false,
    })
    await buildAppMenu()

    const entry = item('projection-start')
    expect(entry.accelerator).toBe('Cmd+Return')
    expect(entry.text).toBe('Start Projection')
    expect(entry.enabled).toBe(true)
    expect(submenuItems('Window')).toContain(entry)

    // Both entries act through the one gate helper (the Rust authority).
    entry.action?.()
    expect(projectionWindowMock.toggleProjectionGate).toHaveBeenCalledTimes(1)

    // 开演'd — the label flips to the withdraw wording.
    useSessionStore.setState({ projectionStarted: true })
    await buildAppMenu()
    expect(item('projection-start').text).toBe('Withdraw Projection')

    // No venue screen — the accelerator stays present but inert.
    useProjectionStore.setState({ windowExists: false })
    await buildAppMenu()
    expect(item('projection-start').enabled).toBe(false)

    // Off-ready sessions never enable it (the Rust guard's twin).
    useProjectionStore.setState({ windowExists: true })
    useSessionStore.setState({ sessionStatus: 'starting' })
    await buildAppMenu()
    expect(item('projection-start').enabled).toBe(false)
  })

  // v1.5.0 (#131): the keyboard scope dispatch — the accelerators are
  // app-wide, their effect is per-window.
  it('scopes ⌘±/⌘0 to the focused window — two independent zoom values', async () => {
    useSessionStore.setState({ sessionStatus: 'ready', monitorZoom: 100 })
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'projection',
    })
    item('zoom-in').action?.()
    await vi.waitFor(() =>
      expect(emitTo).toHaveBeenCalledWith(
        'projection',
        'pnds:projection-action',
        {
          kind: 'zoom-in',
        }
      )
    )
    // The main window's zoom is untouched while the projection zooms.
    expect(useSessionStore.getState().monitorZoom).toBe(100)

    // Main focused — the existing store actions, nothing forwarded.
    vi.mocked(emitTo).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    item('zoom-in').action?.()
    await vi.waitFor(() =>
      expect(useSessionStore.getState().monitorZoom).toBe(110)
    )
    expect(emitTo).not.toHaveBeenCalledWith(
      'projection',
      'pnds:projection-action',
      expect.anything()
    )

    // ⌘0 resets the focused window's own value.
    item('actual-size').action?.()
    await vi.waitFor(() =>
      expect(useSessionStore.getState().monitorZoom).toBe(100)
    )
  })

  it("reloads BOTH windows' monitors on ⌘⇧R", async () => {
    useSessionStore.setState({ sessionStatus: 'ready' })
    const before = useSessionStore.getState().monitorReloadNonce

    item('reload-monitor').action?.()

    await vi.waitFor(() =>
      expect(useSessionStore.getState().monitorReloadNonce).toBe(before + 1)
    )
    expect(emitTo).toHaveBeenCalledWith(
      'projection',
      'pnds:projection-action',
      {
        kind: 'reload-monitor',
      }
    )
  })

  it('enables Window refresh for a retained Client score and routes it to native Client refresh', async () => {
    const client = useClientParticipationStore
    const previous = client.getState().snapshot
    const idle = client.getInitialState().snapshot
    useCreationStore.setState({ active: false })
    usePerformanceRoleStore.getState().selectRole('client')
    client.setState({ snapshot: idle })
    vi.mocked(commands.refreshClientPerformance).mockClear()
    vi.mocked(emitTo).mockClear()
    await buildAppMenu()
    expect(item('reload-monitor').enabled).toBe(false)
    const stopWatching = setupMenuStateListener()
    const score = {
      ...idle,
      revision: 1,
      phase: 'disconnected' as const,
      pageUrl: 'http://127.0.0.1:51000/',
    }
    const refreshed = {
      ...score,
      revision: 2,
      phase: 'open' as const,
      pageUrl: 'http://127.0.0.1:51000/?pndsClientPass=new',
    }
    vi.mocked(commands.refreshClientPerformance).mockResolvedValueOnce({
      status: 'ok',
      data: refreshed,
    })
    try {
      client.setState({ snapshot: score })
      await vi.waitFor(() => expect(item('reload-monitor').enabled).toBe(true))
      expect(item('reload-monitor').accelerator).toBe('Cmd+Shift+R')
      item('reload-monitor').action?.()
      item('reload-monitor').action?.()
      await vi.waitFor(() => expect(client.getState().snapshot).toBe(refreshed))
      expect(commands.refreshClientPerformance).toHaveBeenCalledOnce()
      expect(emitTo).not.toHaveBeenCalled()
    } finally {
      stopWatching()
      client.setState({ snapshot: previous })
      usePerformanceRoleStore.getState().selectRole('host')
    }
  })

  it('routes Window refresh through creation saved-page protection', () => {
    useCreationStore.setState({ active: true })
    const refresh = vi
      .spyOn(useCreationTestStore.getState(), 'refresh')
      .mockResolvedValueOnce()
    item('reload-monitor').action?.()
    expect(refresh).toHaveBeenCalledOnce()
    expect(item('reload-monitor').accelerator).toBe('Cmd+Shift+R')
  })

  it('reserves native Escape only for the expanded main creation monitor without an App confirmation', async () => {
    useCreationStore.setState({
      active: true,
      modePhase: 'idle',
      opening: false,
    })
    useCreationTestStore.getState().setExpanded(true)
    useSessionStore.setState({ commandPending: false })
    useSettingsStore.setState({ settingsOpen: false })
    useWindowStore.setState({ confirmCloseOpen: false, quitConfirmOpen: false })
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    captured.menuItems = []
    await buildAppMenu()
    expect(item('restore-creation-workspace')).toMatchObject({
      accelerator: 'Escape',
      enabled: true,
    })
    useWindowStore.setState({ confirmCloseOpen: true })
    captured.menuItems = []
    await buildAppMenu()
    expect(item('restore-creation-workspace').enabled).toBe(false)
    useWindowStore.setState({ confirmCloseOpen: false })
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'help',
    })
    captured.menuItems = []
    await buildAppMenu()
    expect(item('restore-creation-workspace').enabled).toBe(false)
    useCreationStore.setState({ active: false })
    useCreationTestStore.getState().setExpanded(false)
  })

  it('hides only the focused performer and leaves monitor zoom and the runtime unchanged', async () => {
    vi.mocked(commands.closeWindowWithFade).mockClear()
    vi.mocked(commands.stopProject).mockClear()
    vi.mocked(commands.closeCreationPerformerWindows).mockClear()
    const label = 'performer-00000000-0000-4000-8000-000000000001'
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: label,
    })
    useSessionStore.setState({ sessionStatus: 'ready', monitorZoom: 100 })
    await buildAppMenu()
    item('close-window').action?.()
    await vi.waitFor(() =>
      expect(commands.setCreationPerformerVisibility).toHaveBeenCalledWith(
        label,
        false
      )
    )
    item('zoom-in').action?.()
    await Promise.resolve()
    expect(useSessionStore.getState().monitorZoom).toBe(100)
    expect(commands.stopProject).not.toHaveBeenCalled()
    expect(commands.closeWindowWithFade).not.toHaveBeenCalled()
  })

  it("toggles the FOCUSED window's fullscreen on ⌃⌘F", async () => {
    vi.mocked(commands.toggleFullscreen).mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'projection',
    })
    item('toggle-fullscreen').action?.()
    await vi.waitFor(() =>
      expect(
        projectionWindowMock.toggleProjectionFullscreen
      ).toHaveBeenCalledTimes(1)
    )
    expect(commands.toggleFullscreen).not.toHaveBeenCalled()

    // Main focused — the shared §7.4 action.
    projectionWindowMock.toggleProjectionFullscreen.mockClear()
    vi.mocked(commands.focusedWindowLabel).mockResolvedValue({
      status: 'ok',
      data: 'main',
    })
    item('toggle-fullscreen').action?.()
    await vi.waitFor(() =>
      expect(commands.toggleFullscreen).toHaveBeenCalledTimes(1)
    )
    expect(
      projectionWindowMock.toggleProjectionFullscreen
    ).not.toHaveBeenCalled()
  })
})
