import {
  act,
  fireEvent,
  render,
  screen,
  within,
  waitFor,
  createFolderOrFail,
} from '@/test/test-utils'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useProjectStore, UTILITIES_FOLDER_ID } from '@/store/project-store'
import { useSessionStore } from '@/store/session-store'
import { useKeyboardStore } from '@/store/keyboard-store'
import { Sidebar } from './Sidebar'
import { commands, type Manifest } from '@/lib/tauri-bindings'

vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('sonner', () => ({
  toast: { info: vi.fn(), error: vi.fn() },
}))

const manifest: Manifest = {
  schemaVersion: 1,
  id: 'inarticulate-iii',
  name: 'Inarticulate III',
  version: '0.1.0',
  description: null,
  scoreServer: {
    entry: 'server.js',
    workingDirectory: '.',
    performerPort: 6868,
    monitorPort: 6869,
  },
  audio: {
    defaultMode: 'internal',
    supportedModes: ['internal', 'external', 'none'],
    synthdefs: ['supercollider/synthdefs/inarticulate-iii.scsyndef'],
    scsynth: { sampleRate: 48000, blockSize: 64, audioBusChannels: 128 },
    standaloneTarget: null,
  },
}

const FIRST_PATH = '/Users/test/Inarticulate III'
const SECOND_PATH = '/Users/test/PNDS Score 1'

/**
 * v1.2.2 (issue #29): the project column's polish — the import entry at
 * the column's end, the running project's accent bar, and the icon empty
 * states. (Folder tags shipped with the first #29 cut's flat Home view
 * and went away with it — Home lists ungrouped projects only.) The
 * fade/avoidance scroll math lives in list-reveal.test.ts plus
 * Sidebar.scroll.test.tsx.
 */
describe('Sidebar project list (v1.2.2, issue #29)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useKeyboardStore.getState().setCommandKeyPressed(false)
    useProjectStore.setState({
      currentProject: null,
      recentProjectPaths: [FIRST_PATH, SECOND_PATH],
      projectFolders: [],
      pendingPreflightPath: null,
      activeFolderId: null,
      renameTarget: null,
      preflightStatus: 'idle',
      preflightError: null,
      manifestProjectNames: {},
      bundleIdentities: {},
      bundleVersionChoices: {},
    })
    useSessionStore.getState().resetSession()
  })

  describe('project versions', () => {
    it('reserves the version control for grouped bundles across hover, selection and Command', () => {
      const older = {
        path: '/installed/v1',
        id: 'installed',
        name: 'Installed',
        version: '1.0.0',
      }
      const newer = { ...older, path: '/installed/v2', version: '2.0.0' }
      const single = {
        ...older,
        id: 'solo',
        path: '/installed/solo',
        version: '3.1.0',
      }
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        recentProjectPaths: [FIRST_PATH, single.path, older.path, newer.path],
        bundleIdentities: Object.fromEntries(
          [older, newer, single].map(member => [member.path, member])
        ),
      })
      render(<Sidebar variant="static" />)
      const picker = screen.getByRole('button', {
        name: 'Versions for Installed (2.0.0)',
      })
      fireEvent.mouseEnter(screen.getByTitle(single.path))
      act(() => useKeyboardStore.getState().setCommandKeyPressed(true))
      expect(screen.getByText('2.0.0')).toBeVisible()
      expect(picker).toContainElement(screen.getByText('2.0.0'))
      for (const path of [FIRST_PATH, single.path]) {
        const card = screen.getByTitle(path).closest('[data-project-path]')
        expect(card?.querySelector('.desktop-project-version')).toBeNull()
        expect(card?.querySelectorAll('button')).toHaveLength(1)
      }
      expect(commands.preflightProject).not.toHaveBeenCalled()
    })
  })

  describe('the import entry', () => {
    it('lives at the column end with its label; the switch row carries no "+"', () => {
      render(<Sidebar variant="static" />)

      const scroller = screen.getByTestId('project-list-scroll')
      const button = screen.getByTestId('add-project-button')
      expect(scroller).toContainElement(button)
      // It closes the column: the last content child after every card.
      expect(screen.getByTestId('project-list-content').lastElementChild).toBe(
        button
      )
      expect(button).toHaveTextContent('Import project')
      expect(button.querySelector('svg')).not.toBeNull()

      // The switch row is only the track now.
      expect(
        within(screen.getByTestId('folder-switch')).queryByTestId(
          'add-project-button'
        )
      ).not.toBeInTheDocument()
    })

    it('still shows in the empty unfiled view, after the empty state', () => {
      useProjectStore.setState({ recentProjectPaths: [] })
      render(<Sidebar variant="static" />)

      const scroller = screen.getByTestId('project-list-scroll')
      const empty = screen.getByTestId('no-projects-empty')
      const button = screen.getByTestId('add-project-button')
      expect(scroller).toContainElement(empty)
      expect(screen.getByTestId('project-list-content').lastElementChild).toBe(
        button
      )
      expect(
        empty.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    })

    it('hides inside the fixed Utilities view — bundled tools, not imports', () => {
      useProjectStore.setState({
        projectFolders: [
          { id: UTILITIES_FOLDER_ID, name: 'Utilities', projectPaths: [] },
        ],
        activeFolderId: UTILITIES_FOLDER_ID,
      })
      render(<Sidebar variant="static" />)

      expect(screen.queryByTestId('add-project-button')).not.toBeInTheDocument()
    })

    it('disables while a session is busy', () => {
      useSessionStore.setState({ sessionStatus: 'starting' })
      render(<Sidebar variant="static" />)

      expect(screen.getByTestId('add-project-button')).toBeDisabled()
    })
  })

  describe('the card-selection pill', () => {
    /** jsdom performs no layout — pin the offsets the pill measures. */
    function pinCardBox(el: HTMLElement, top: number, height: number) {
      Object.defineProperty(el, 'offsetTop', {
        configurable: true,
        get: () => top,
      })
      Object.defineProperty(el, 'offsetHeight', {
        configurable: true,
        get: () => height,
      })
    }

    it('slides down and back up with sidebar arrow selection', async () => {
      vi.mocked(commands.preflightProject)
        .mockResolvedValueOnce({
          status: 'ok',
          data: { ...manifest, name: 'PNDS Score 1' },
        })
        .mockResolvedValueOnce({
          status: 'ok',
          data: manifest,
        })
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
      })
      render(<Sidebar variant="static" />)

      // The column's real geometry: 26px top inset, 56px cards, 4px gap.
      pinCardBox(screen.getByTestId('current-project-card'), 26, 56)
      const secondCard = screen.getAllByTestId('project-entry')[0]
      if (!secondCard) throw new Error('Expected a second project card')
      pinCardBox(secondCard, 86, 56)

      // Actual arrow navigation follows the same animated geometry as clicks.
      const sidebar = screen.getByTestId('sidebar')
      fireEvent.mouseEnter(sidebar)
      fireEvent.keyDown(sidebar, { key: 'ArrowDown' })
      await waitFor(() => {
        expect(useProjectStore.getState().currentProject?.path).toBe(
          SECOND_PATH
        )
      })

      const pill = screen.getByTestId('card-selection-pill')
      expect(pill.style.transform).toBe('translateY(86px)')
      expect(pill.style.height).toBe('56px')
      expect(pill.style.opacity).toBe('1')
      // Both cards sit in this view — the move animates with the class
      // transition (no inline override).
      expect(pill.style.transition).toBe('')
      fireEvent.keyDown(sidebar, { key: 'ArrowUp' })
      await waitFor(() => {
        expect(useProjectStore.getState().currentProject?.path).toBe(FIRST_PATH)
      })
      expect(pill.style.transform).toBe('translateY(26px)')
      expect(pill.style.transition).toBe('')
    })

    it('reappears in place after a view switch instead of sliding from the old view', () => {
      const folderId = createFolderOrFail('Setlist')
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
        projectFolders: [
          { id: folderId, name: 'Setlist', projectPaths: [SECOND_PATH] },
        ],
      })
      render(<Sidebar variant="static" />)

      // Anchored on the Home view's card; switching views clears the
      // selection and the pill goes invisible (stale geometry kept).
      act(() => {
        useProjectStore.setState({
          currentProject: null,
          activeFolderId: folderId,
          preflightStatus: 'idle',
        })
      })
      expect(screen.getByTestId('card-selection-pill').style.opacity).toBe('0')

      // The folder view's only card — select it (the ⌘↓ entry-from-end
      // path). The old anchor is not in this view: the pill must snap
      // into place, not slide up from the previous view's offsets.
      const folderCard = screen.getByTestId('project-entry')
      pinCardBox(folderCard, 26, 56)
      act(() => {
        useProjectStore.setState({
          currentProject: { path: SECOND_PATH, manifest },
          preflightStatus: 'ready',
        })
      })

      const pill = screen.getByTestId('card-selection-pill')
      expect(pill.style.transform).toBe('translateY(26px)')
      expect(pill.style.opacity).toBe('1')
      expect(pill.style.transition).toBe('none')
    })

    it('hides when the selection is not in the visible view', () => {
      const folderId = createFolderOrFail('Setlist')
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
        projectFolders: [
          { id: folderId, name: 'Setlist', projectPaths: [SECOND_PATH] },
        ],
        activeFolderId: folderId,
      })
      render(<Sidebar variant="static" />)

      // FIRST_PATH (the selection) lives outside the folder view — the
      // pill keeps its last geometry but goes invisible.
      expect(screen.getByTestId('card-selection-pill').style.opacity).toBe('0')
    })
  })

  describe('the running bar', () => {
    it('appears on the session project card once the session starts, not while idle (#39)', () => {
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
      })
      const { rerender } = render(<Sidebar variant="static" />)

      // Idle selection: pill-highlighted (the card itself carries no
      // background — the selection pill slides under it), no bar.
      const idleCard = screen.getByTestId('current-project-card')
      expect(idleCard.className).not.toContain('hover:bg-')
      expect(screen.getByTestId('card-selection-pill')).toBeInTheDocument()
      expect(
        within(idleCard).queryByTestId('running-bar')
      ).not.toBeInTheDocument()

      useSessionStore.setState({
        sessionStatus: 'starting',
        sessionProjectPath: FIRST_PATH,
      })
      rerender(<Sidebar variant="static" />)
      const startingCard = screen.getByTestId('current-project-card')
      expect(
        within(startingCard).getByTestId('running-bar')
      ).toBeInTheDocument()

      useSessionStore.setState({ sessionStatus: 'ready' })
      rerender(<Sidebar variant="static" />)
      expect(
        within(screen.getByTestId('current-project-card')).getByTestId(
          'running-bar'
        )
      ).toBeInTheDocument()

      // Stopping the session: the bar goes, the white selection stays.
      useSessionStore.setState({
        sessionStatus: 'idle',
        sessionProjectPath: null,
      })
      rerender(<Sidebar variant="static" />)
      const stoppedCard = screen.getByTestId('current-project-card')
      expect(
        within(stoppedCard).queryByTestId('running-bar')
      ).not.toBeInTheDocument()
      expect(stoppedCard.className).not.toContain('hover:bg-')
    })

    /** v1.2.3 (#39): the bar follows the SESSION's project — selecting
     * another card while one runs moves the pill but never the bar. */
    it('stays on the session project while another card is selected (#39)', () => {
      useProjectStore.setState({
        currentProject: { path: SECOND_PATH, manifest },
        preflightStatus: 'ready',
      })
      useSessionStore.setState({
        sessionStatus: 'ready',
        sessionProjectPath: FIRST_PATH,
      })
      render(<Sidebar variant="static" />)

      // The pill (selection) sits on B; the running bar stays on A.
      const cardA = document.querySelector<HTMLElement>(
        `[data-project-path="${CSS.escape(FIRST_PATH)}"]`
      )
      const cardB = document.querySelector<HTMLElement>(
        `[data-project-path="${CSS.escape(SECOND_PATH)}"]`
      )
      if (!cardA || !cardB) throw new Error('Expected both project cards')
      expect(within(cardA).getByTestId('running-bar')).toBeInTheDocument()
      expect(within(cardB).queryByTestId('running-bar')).not.toBeInTheDocument()
      expect(
        within(cardA).queryByTestId('card-preflight-error')
      ).not.toBeInTheDocument()
    })

    it('never marks a card the session does not own, even mid-session', () => {
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
      })
      useSessionStore.setState({
        sessionStatus: 'ready',
        sessionProjectPath: FIRST_PATH,
      })
      render(<Sidebar variant="static" />)

      const [entry] = screen.getAllByTestId('project-entry')
      if (!entry) throw new Error('Expected a non-current project card')
      expect(within(entry).queryByTestId('running-bar')).not.toBeInTheDocument()
    })
  })

  /** v1.2.3 (#39): the selected project's preflight verdict shows on its
   * card — a spinner while checking, a danger icon (tooltip = the raw
   * error) when it failed. */
  describe('the card preflight verdict (#39)', () => {
    it('shows a spinner on the card being checked', () => {
      useProjectStore.setState({
        pendingPreflightPath: SECOND_PATH,
        preflightStatus: 'checking',
      })
      render(<Sidebar variant="static" />)

      const cardB = document.querySelector<HTMLElement>(
        `[data-project-path="${CSS.escape(SECOND_PATH)}"]`
      )
      if (!cardB) throw new Error('Expected the second project card')
      expect(
        within(cardB).getByTestId('card-preflight-checking')
      ).toBeInTheDocument()
      expect(
        within(cardB).queryByTestId('card-preflight-error')
      ).not.toBeInTheDocument()
    })

    it('shows the error state on a failed card, with the raw error as tooltip', () => {
      useProjectStore.setState({
        failedPreflightPath: SECOND_PATH,
        preflightStatus: 'error',
        preflightErrors: {
          [SECOND_PATH]: 'Port 6868 is already in use.',
        },
      })
      render(<Sidebar variant="static" />)

      const cardB = document.querySelector<HTMLElement>(
        `[data-project-path="${CSS.escape(SECOND_PATH)}"]`
      )
      if (!cardB) throw new Error('Expected the second project card')
      const errorBadge = within(cardB).getByTestId('card-preflight-error')
      expect(errorBadge).toBeInTheDocument()
      expect(errorBadge).toHaveAttribute(
        'title',
        'Port 6868 is already in use.'
      )
      // The failed selection keeps its pill.
      expect(
        within(cardB).queryByTestId('card-preflight-checking')
      ).not.toBeInTheDocument()
    })

    /** User report after #63: a broken project (dependencies missing, port
     * held, …) must stay REMOVABLE — the error icon lives in the LEFT slot
     * so it can never crowd out the ✕. */
    it('a failed card carries the error icon on the left and stays removable', async () => {
      const userEvent = (await import('@testing-library/user-event')).default
      useProjectStore.setState({
        failedPreflightPath: SECOND_PATH,
        preflightStatus: 'error',
        preflightErrors: {
          [SECOND_PATH]: 'Project dependencies are missing.',
        },
      })
      render(<Sidebar variant="static" />)

      const cardB = document.querySelector<HTMLElement>(
        `[data-project-path="${CSS.escape(SECOND_PATH)}"]`
      )
      if (!cardB) throw new Error('Expected the second project card')
      const titleButton = within(cardB).getByRole('button', {
        name: /pnds score 1/i,
      })
      const errorBadge = within(cardB).getByTestId('card-preflight-error')
      // The error remains visible beside the title.
      expect(
        titleButton.compareDocumentPosition(errorBadge) &
          Node.DOCUMENT_POSITION_PRECEDING
      ).toBeTruthy()

      fireEvent.contextMenu(cardB)
      await userEvent.click(
        screen.getByRole('menuitem', { name: 'Remove project card' })
      )
      const state = useProjectStore.getState()
      expect(state.recentProjectPaths).toEqual([FIRST_PATH])
      // The card's transient state goes with it — no stale failed
      // selection or error entry outlives the card.
      expect(state.failedPreflightPath).toBeNull()
      expect(state.preflightStatus).toBe('idle')
      expect(state.preflightErrors).toEqual({})
    })
  })

  describe('empty states', () => {
    it('the unfiled empty state pairs its icon with the copy', () => {
      useProjectStore.setState({ recentProjectPaths: [] })
      render(<Sidebar variant="static" />)

      const empty = screen.getByTestId('no-projects-empty')
      expect(empty).toHaveTextContent('No projects opened yet')
      expect(empty.querySelector('svg')).not.toBeNull()
    })

    it('the folder empty state pairs its icon with the copy', () => {
      useProjectStore.setState({
        projectFolders: [{ id: 'f1', name: 'Set list', projectPaths: [] }],
        activeFolderId: 'f1',
      })
      render(<Sidebar variant="static" />)

      const empty = screen.getByTestId('folder-empty')
      expect(empty).toHaveTextContent('This folder is empty')
      expect(empty.querySelector('svg')).not.toBeNull()
    })

    it('renders identically in the overlay variant', () => {
      useProjectStore.setState({
        currentProject: { path: FIRST_PATH, manifest },
        preflightStatus: 'ready',
      })
      useSessionStore.setState({
        sessionStatus: 'ready',
        sessionProjectPath: FIRST_PATH,
      })
      render(<Sidebar variant="overlay" />)

      expect(
        within(screen.getByTestId('current-project-card')).getByTestId(
          'running-bar'
        )
      ).toBeInTheDocument()
      expect(screen.getByTestId('add-project-button')).toBeInTheDocument()
    })
  })
})
