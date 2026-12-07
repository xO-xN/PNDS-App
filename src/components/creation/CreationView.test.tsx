import {
  editText,
  editorView,
  editorWithText,
  findEditorWithText,
} from '@/test/text-editor'
import { seedCreationDraft } from '@/test/creation-files'
import { CreationConsoleFromStores } from '@/test/creation-console'
import {
  creationProjectAction,
  creationFileButton,
  creationFileAction,
} from '@/test/desktop-actions'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { open } from '@tauri-apps/plugin-dialog'
import { within } from '@testing-library/react'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { act, fireEvent, render, screen, waitFor } from '@/test/test-utils'
import { useCommandKeyboard } from '@/hooks/use-command-keyboard'
import {
  commands,
  type CreationContent,
  type CreationError,
  type CreationWorkspace,
  type Result,
} from '@/lib/tauri-bindings'
import { useCreationReadingStore } from '@/store/creation-reading-store'
import { useCreationStore } from '@/store/creation-store'
import { useCreationFilesStore } from '@/store/creation-files-store'
import { useSessionStore } from '@/store/session-store'
import { CreationView } from './CreationView'
import { DesktopBar } from '@/components/shell/DesktopBar'

const first: CreationWorkspace = {
  project: {
    identity: 'first',
    root: '/draft',
    name: 'Draft',
    source: 'folder',
  },
  files: [
    { path: 'public/score.js', kind: 'text', category: 'pages', size: 13 },
  ],
}

describe('creation reading workspace', () => {
  it('retains the same unsaved editor while switching purpose and real file views', async () => {
    const path = 'public/monitor.js'
    useCreationStore.setState({
      workspace: {
        ...first,
        files: [{ path, kind: 'text', category: 'pages', size: 13 }],
      },
    })
    vi.mocked(commands.readCreationFile).mockResolvedValue({
      status: 'ok',
      data: { kind: 'text', text: 'let count = 1', version: 'v1' },
    })
    render(<CreationView />)
    await userEvent.click(screen.getByRole('treeitem', { name: path }))
    const editor = await screen.findByRole('textbox', { name: path })
    editText(editor, 'let count = 2')
    await userEvent.click(screen.getByRole('button', { name: 'File list' }))
    expect(screen.getByRole('textbox', { name: path })).toBe(editor)
    expect(screen.getByRole('treeitem', { name: path })).toHaveTextContent(
      /^monitor.js/
    )
    await userEvent.click(screen.getByRole('button', { name: 'Purpose view' }))
    expect(screen.getByRole('textbox', { name: path })).toBe(editor)
    expect(useCreationFilesStore.getState().drafts[path]?.text).toBe(
      'let count = 2'
    )
    expect(commands.saveCreationFile).not.toHaveBeenCalled()
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })
  it('creates a code file from the sidebar, opens its editor and saves pasted code', async () => {
    useCreationStore.setState({ workspace: first })
    vi.mocked(commands.createCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: {
        path: 'public/Grid.js',
        kind: 'text',
        category: 'pages',
        size: 0,
      },
    })
    vi.mocked(commands.readCreationFile).mockResolvedValue({
      status: 'ok',
      data: { kind: 'text', text: '', version: 'empty-version' },
    })
    vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: 'saved-version',
    })
    render(<CreationView />)
    await userEvent.click(screen.getByRole('button', { name: 'New…' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'New file' }))
    const dialog = screen.getByRole('form', { name: 'New file' })
    fireEvent.change(
      within(dialog).getByRole('textbox', { name: 'Path inside the project' }),
      { target: { value: 'public/Grid.js' } }
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create file' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    )
    const editor = await screen.findByRole('textbox', {
      name: 'public/Grid.js',
    })
    editText(editor, 'class Grid {}')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() =>
      expect(commands.saveCreationFile).toHaveBeenCalledWith(
        'first',
        'public/Grid.js',
        'class Grid {}',
        'empty-version'
      )
    )
    expect(creationFileButton('public/Grid.js')).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    useCreationReadingStore.getState().syncWorkspace(null)
    useSessionStore.setState({ sessionStatus: 'idle' })
    useCreationStore.setState({
      modePhase: 'idle',
      modePlan: null,
      modeError: null,
      hoverPaused: false,
      modePointerInside: false,
      restoreModeFocus: false,
      active: true,
      workspace: null,
      recentPaths: ['/draft'],
      opening: false,
      request: null,
      error: null,
    })
    useCreationFilesStore.setState({
      drafts: {},
      activePath: null,
      renameNote: null,
    })
  })

  it('opens a real directory selection, reads and finds text, and opens Finder through the trusted identity', async () => {
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValueOnce({
      status: 'ok',
      data: '/draft',
    })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: first,
    })
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'text', text: 'alpha beta alpha', version: 'v1' },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    const home = screen.getByRole('main')
    expect(home).toHaveAttribute('data-creation-home')
    expect(home.parentElement?.querySelector('aside')).not.toBeInTheDocument()
    fireEvent.click(
      within(home).getByRole('button', {
        name: 'Open project folder or bundle',
      })
    )
    fireEvent.click(
      await screen.findByRole('treeitem', { name: 'public/score.js' })
    )
    expect(home).not.toBeInTheDocument()
    expect(
      screen.getByRole('treeitem', { name: 'public/score.js' }).closest('aside')
    ).toHaveAttribute('data-sidebar-surface')
    await findEditorWithText('alpha beta alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Find and replace' }))
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find in current file' }),
      { target: { value: 'alpha' } }
    )
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
    const editor = screen.getByRole('textbox', {
      name: 'public/score.js',
    })
    expect(editorView(editor).state.selection.main.from).toBe(0)
    expect(editorView(editor).state.selection.main.to).toBe(5)
    fireEvent.contextMenu(
      screen.getByRole('treeitem', { name: 'public/score.js' })
    )
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'Open in Finder' })
    )
    await waitFor(() =>
      expect(commands.revealCreationPath).toHaveBeenCalledWith(
        'first',
        'public/score.js'
      )
    )
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'PNDS creation assistant' })
    ).toHaveAttribute('aria-pressed', 'false')
    expect(commands.beginAssistantRequest).not.toHaveBeenCalled()
  })

  it('opens a selected .pnds in the reading workspace without importing or running it', async () => {
    const archive = '/Downloads/Score 1.3.pnds'
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValueOnce({
      status: 'ok',
      data: archive,
    })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: {
        ...first,
        project: {
          ...first.project,
          identity: 'bundle-view',
          source: 'bundle',
        },
      },
    })
    vi.mocked(commands.readCreationFile).mockResolvedValue({
      status: 'ok',
      data: { kind: 'text', text: '// shipped performer', version: 'v1' },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Open project folder or bundle' })
    )
    fireEvent.click(
      await screen.findByRole('treeitem', { name: 'public/score.js' })
    )
    await findEditorWithText('// shipped performer')
    expect(commands.prepareCreationProject).toHaveBeenCalledWith(archive)
    expect(commands.readCreationFile).toHaveBeenCalledWith(
      'bundle-view',
      'public/score.js'
    )
    expect(commands.installBundle).not.toHaveBeenCalled()
    expect(commands.startCreationProject).not.toHaveBeenCalled()
  })

  it('keeps the current draft available after a corrupt bundle is selected', async () => {
    const archive = '/Downloads/corrupt.pnds'
    useCreationStore.setState({ workspace: first })
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'text', text: '// saved', version: 'v1' },
    })
    vi.mocked(commands.pickProjectOrBundle).mockResolvedValueOnce({
      status: 'ok',
      data: archive,
    })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'error',
      error: { code: 'invalidProject', detail: 'Corrupt bundle' },
    })
    render(<CreationView />)
    fireEvent.click(creationFileButton('public/score.js'))
    editText(await findEditorWithText('// saved'), '// unsaved draft')

    await userEvent.click(
      screen.getByRole('button', { name: 'Switch to another project' })
    )
    await userEvent.click(
      await screen.findByRole('menuitem', {
        name: 'Open project folder or bundle',
      })
    )
    await waitFor(() =>
      expect(commands.prepareCreationProject).toHaveBeenCalledExactlyOnceWith(
        archive
      )
    )
    await waitFor(() => expect(useCreationStore.getState().opening).toBe(false))
    expect(editorWithText('// unsaved draft')).toBeVisible()
    expect(commands.closeCreationProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })

  it('creates an editable project in the chosen parent from the displayed bundle', async () => {
    const archived = {
      ...first,
      project: {
        ...first.project,
        identity: 'bundle-view',
        source: 'bundle' as const,
      },
    }
    useCreationStore.setState({ workspace: archived })
    vi.mocked(open)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/new-scores')
    vi.mocked(commands.createProjectFromBundle).mockResolvedValueOnce({
      status: 'ok',
      data: {
        ...first,
        project: {
          ...first.project,
          identity: 'fork',
          root: '/new-scores/draft-pnds',
        },
        initialGitHead: 'initial',
      },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )

    const create = screen.getByRole('button', {
      name: 'Create project from bundle',
    })
    expect(screen.getByText('Read-only · .pnds bundle')).toBeVisible()
    await userEvent.click(create)
    expect(commands.createProjectFromBundle).not.toHaveBeenCalled()
    expect(screen.getByText('Read-only · .pnds bundle')).toBeVisible()

    await userEvent.click(create)
    await screen.findByRole('button', { name: 'Version history' })
    expect(commands.createProjectFromBundle).toHaveBeenCalledExactlyOnceWith(
      'bundle-view',
      '/new-scores',
      'draft-pnds'
    )
    expect(screen.queryByText('Read-only · .pnds bundle')).toBeNull()
    expect(commands.startCreationProject).not.toHaveBeenCalled()
  })

  it('keeps the launch actions together on the empty creation home', async () => {
    useCreationStore.setState({ recentPaths: [] })
    render(<CreationView />)
    const home = within(screen.getByRole('main'))
    expect(
      home.getByRole('heading', { name: 'Creation workspace' })
    ).toBeVisible()
    expect(
      home.getByRole('heading', { name: 'Recent creations' })
    ).toBeVisible()
    expect(home.getByText('No recent creations yet.')).toBeVisible()
    expect(
      home.getByRole('button', { name: 'Open project folder or bundle' })
    ).toBeEnabled()
    expect(
      home.getByRole('button', { name: 'Clone from GitHub…' })
    ).toBeEnabled()

    const newProject = home.getByRole('button', { name: 'New project' })
    await userEvent.click(newProject)
    const dialog = await screen.findByRole('dialog', { name: 'New project' })
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    )
    expect(dialog).not.toBeInTheDocument()
    await waitFor(() => expect(newProject).toHaveFocus())
    expect(commands.createBlankProject).not.toHaveBeenCalled()
  })

  it('opens the existing GitHub clone dialog and returns focus to the home action on cancel', async () => {
    render(<CreationView />)
    const clone = within(screen.getByRole('main')).getByRole('button', {
      name: 'Clone from GitHub…',
    })
    await userEvent.click(clone)
    const dialog = await screen.findByRole('dialog', {
      name: 'Clone from GitHub…',
    })

    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Cancel' })
    )
    await waitFor(() => expect(clone).toHaveFocus())
    expect(dialog).not.toBeInTheDocument()
    expect(useCreationStore.getState().workspace).toBeNull()
  })

  it('expands long creation history and opens the chosen same-name folder', async () => {
    const archive = '/archive/draft'
    useCreationStore.setState({
      recentPaths: ['/draft', '/opening', '/two', '/three', archive],
    })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: {
        ...first,
        project: { ...first.project, identity: 'archive', root: archive },
      },
    })
    render(<CreationView />)
    const main = screen.getByRole('main')
    const home = within(main)
    expect(home.getAllByRole('button', { name: 'draft' })).toHaveLength(1)

    await userEvent.click(
      home.getByRole('button', { name: 'Show all 5 projects' })
    )
    await userEvent.click(
      home.getByRole('button', { name: 'Show fewer projects' })
    )
    expect(home.getAllByRole('button', { name: 'draft' })).toHaveLength(1)
    await userEvent.click(
      home.getByRole('button', { name: 'Show all 5 projects' })
    )
    const archivedProject = home.getByRole('button', {
      name: 'draft',
      description: '/archive',
    })
    await userEvent.click(archivedProject)

    expect(
      await screen.findByRole('treeitem', { name: 'public/score.js' })
    ).toBeVisible()
    expect(main).not.toBeInTheDocument()
    expect(commands.prepareCreationProject).toHaveBeenCalledExactlyOnceWith(
      archive
    )
    expect(useCreationStore.getState().workspace?.project.root).toBe(archive)
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('removes a recent creation without opening or deleting the project', async () => {
    useCreationStore.setState({ recentPaths: ['/draft', '/older'] })
    render(<CreationView />)
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove draft from recent creations' })
    )
    expect(useCreationStore.getState().recentPaths).toEqual(['/older'])
    expect(
      screen.queryByRole('button', { name: 'draft' })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'older' })).toHaveFocus()
    await waitFor(() =>
      expect(commands.savePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ recentCreationProjects: ['/older'] })
      )
    )
    expect(commands.prepareCreationProject).not.toHaveBeenCalled()
    expect(commands.closeCreationProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })

  it('opens an anchored project menu from the titlebar while retaining the file draft', async () => {
    useCreationStore.setState({ workspace: first })
    seedCreationDraft('public/score.js', 'saved', 'v1')
    useCreationFilesStore.getState().edit('public/score.js', 'unsaved')
    useCreationFilesStore.getState().setActivePath('public/score.js')
    render(<CreationView />)
    const topbar = document.querySelector<HTMLElement>('[data-creation-topbar]')
    if (!topbar) throw new Error('Expected the creation titlebar')
    expect(
      within(topbar).getByRole('button', { name: 'Switch to another project' })
    ).toBeEnabled()
    expect(topbar).toHaveTextContent('Draft')
    expect(topbar).not.toHaveTextContent('Generate .pnds')
    const editor = await findEditorWithText('unsaved')
    await creationProjectAction('Switch to another project')
    const picker = await screen.findByRole('menu', {
      name: 'Switch to another project',
    })
    expect(
      within(picker).getByRole('menuitem', { name: 'Generate .pnds' })
    ).toBeEnabled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(
      useCreationFilesStore.getState().drafts['public/score.js']?.text
    ).toBe('unsaved')
    fireEvent.keyDown(picker, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Switch to another project' })
      ).toHaveFocus()
    )
    expect(editorWithText('unsaved')).toBe(editor)
    expect(commands.prepareCreationProject).not.toHaveBeenCalled()
    expect(commands.startProject).not.toHaveBeenCalled()
    expect(commands.stopProject).not.toHaveBeenCalled()
  })

  it('watches external removal, keeps the draft accessible and explains the saved-disk runtime boundary', async () => {
    useCreationStore.setState({ workspace: first })
    useSessionStore.setState({
      sessionStatus: 'ready',
      sessionProjectPath: '/draft',
    })
    seedCreationDraft('public/score.js', 'my page', 'v1')
    useCreationFilesStore.getState().edit('public/score.js', 'my unsaved page')
    vi.mocked(commands.pollCreationChanges).mockResolvedValueOnce({
      status: 'ok',
      data: { files: [], changed: ['public/score.js'], revision: 1 },
    })
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'error',
      error: { code: 'missing', detail: 'public/score.js' },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    await screen.findByText('Refresh pending')
    expect(
      screen.queryByText('Pages changed on disk · refresh pending')
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Console' }))
    await waitFor(() =>
      expect(commands.toggleCreationConsole).toHaveBeenCalledOnce()
    )
    expect(
      screen.queryByRole('region', { name: 'Console' })
    ).not.toBeInTheDocument()
    render(<CreationConsoleFromStores />)
    expect(
      screen.getByText('Pages changed on disk · refresh pending')
    ).toBeVisible()
    expect(screen.getByText(/unsaved drafts are excluded/i)).toBeVisible()
    fireEvent.click(creationFileButton('public/score.js'))
    await findEditorWithText('my unsaved page')
    expect(await screen.findByLabelText('Disk changed')).toBeInTheDocument()
    expect(commands.startProject).not.toHaveBeenCalled()
  })

  it('shows source-tagged runtime errors in the separate console and copies details while preserving the file draft', async () => {
    useCreationStore.setState({ workspace: first })
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'text', text: 'original', version: 'v1' },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    fireEvent.click(creationFileButton('public/score.js'))
    const editor = await screen.findByRole('textbox', {
      name: 'public/score.js',
    })
    await findEditorWithText('original')
    editText(editor, 'unsaved text')
    const result = await commands.getSessionState()
    if (result.status === 'error') throw new Error(result.error)
    act(() =>
      useSessionStore.getState().applySnapshot({
        ...result.data,
        status: 'error',
        projectPath: '/draft',
        error: 'Node exited',
        outputTail: ['[node] stopped unexpectedly'],
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Console' }))
    await waitFor(() =>
      expect(commands.toggleCreationConsole).toHaveBeenCalledOnce()
    )
    expect(editor).toBeVisible()
    expect(editorView(editor).state.doc.toString()).toBe('unsaved text')
    expect(
      screen.queryByRole('region', { name: 'Console' })
    ).not.toBeInTheDocument()
    render(<CreationConsoleFromStores />)
    await screen.findByText('[node] stopped unexpectedly')
    fireEvent.click(screen.getByRole('button', { name: 'Copy test details' }))
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining('Node exited')
      )
    )
    fireEvent.click(creationFileButton('public/score.js'))
    expect(screen.getByRole('textbox', { name: 'public/score.js' })).toBe(
      editor
    )
    expect(editorView(editor).state.doc.toString()).toBe('unsaved text')
    expect(commands.saveCreationFile).not.toHaveBeenCalled()
  })

  it('keeps the workspace when either selector is cancelled and explains protected source choices', async () => {
    useCreationStore.setState({ workspace: first })
    vi.mocked(commands.describeCreationProjects).mockResolvedValueOnce({
      status: 'ok',
      data: [
        { path: '/draft', project: first.project, error: null },
        {
          path: '/installed',
          project: { ...first.project, source: 'bundle', root: '/installed' },
          error: null,
        },
      ],
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    await creationProjectAction('Switch to another project')
    await within(
      screen.getByRole('menu', { name: 'Switch to another project' })
    ).findByText('Read-only · .pnds bundle')
    fireEvent.keyDown(
      screen.getByRole('menu', { name: 'Switch to another project' }),
      { key: 'Escape' }
    )
    expect(useCreationStore.getState().workspace).toEqual(first)
    expect(commands.prepareCreationProject).not.toHaveBeenCalled()
  })

  it('keeps project actions without an integration recovery entry', async () => {
    useCreationStore.setState({ workspace: first })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    const projectMenu = screen.getByRole('button', {
      name: 'Switch to another project',
    })
    await userEvent.click(projectMenu)
    expect(
      await screen.findByRole('menuitem', {
        name: 'Open project folder or bundle',
      })
    ).toBeVisible()
    expect(
      screen.getByRole('menuitem', { name: 'Generate .pnds' })
    ).toBeVisible()
    expect(
      screen.queryByRole('menuitem', { name: 'Last integration recovery' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('dialog', { name: 'Last integration recovery' })
    ).not.toBeInTheDocument()
    expect(commands.getCreationPendingIntegration).not.toHaveBeenCalled()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(projectMenu).toHaveFocus())
  })

  it('isolates late reads and clears file search and errors when the project changes', async () => {
    let resolveRead!: (result: Result<CreationContent, CreationError>) => void
    vi.mocked(commands.readCreationFile).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveRead = resolve
        })
    )
    useCreationStore.setState({ workspace: first })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    fireEvent.click(creationFileButton('public/score.js'))
    await waitFor(() => expect(commands.readCreationFile).toHaveBeenCalled())
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Search file paths' }),
      { target: { value: 'old' } }
    )
    await act(async () =>
      useCreationStore.setState({
        workspace: {
          ...first,
          project: { ...first.project, identity: 'second', name: 'Second' },
        },
      })
    )
    expect(
      screen.getByRole('searchbox', { name: 'Search file paths' })
    ).toHaveValue('')
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'text', text: 'new contents', version: 'v2' },
    })
    fireEvent.click(creationFileButton('public/score.js'))
    await findEditorWithText('new contents')
    await act(async () =>
      resolveRead({
        status: 'error',
        error: { code: 'missing', detail: 'old error' },
      })
    )
    expect(screen.queryByText(/old error/)).not.toBeInTheDocument()
    expect(
      editorView(
        screen.getByRole('textbox', { name: 'public/score.js' })
      ).state.doc.toString()
    ).toBe('new contents')
  })

  it('previews images on demand and falls back after decoding fails; audio has only file information', async () => {
    const user = userEvent.setup()
    useCreationStore.setState({
      workspace: {
        ...first,
        files: [
          { path: 'image.gif', kind: 'image', category: 'assets', size: 12 },
          { path: 'audio.wav', kind: 'binary', category: 'audio', size: 100 },
        ],
      },
    })
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'image', url: 'data:image/gif;base64,AA==' },
    })
    render(
      <>
        <CreationView />
        <DesktopBar />
      </>
    )
    expect(commands.readCreationFile).not.toHaveBeenCalled()
    fireEvent.click(creationFileButton('image.gif'))
    fireEvent.error(await screen.findByRole('img', { name: 'image.gif' }))
    await screen.findByText(/could not be decoded/)
    await user.click(screen.getByRole('button', { name: 'File actions' }))
    expect(await screen.findByText('GIF · 12 bytes')).toBeVisible()
    await user.keyboard('{Escape}')
    vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
      status: 'ok',
      data: { kind: 'binary' },
    })
    fireEvent.click(creationFileButton('audio.wav'))
    await user.click(screen.getByRole('button', { name: 'File actions' }))
    expect(await screen.findByText('WAV · 100 bytes')).toBeVisible()
    expect(document.querySelector('audio')).toBeNull()
  })

  describe('creation draft editing (#154)', () => {
    const twoFiles: CreationWorkspace = {
      project: first.project,
      files: [
        { path: 'public/score.js', kind: 'text', category: 'pages', size: 13 },
        { path: 'public/notes.js', kind: 'text', category: 'pages', size: 8 },
      ],
    }

    beforeEach(() => {
      vi.clearAllMocks()
      useSessionStore.setState({ sessionStatus: 'idle' })
      useCreationStore.setState({
        modePhase: 'idle',
        modePlan: null,
        modeError: null,
        hoverPaused: false,
        modePointerInside: false,
        restoreModeFocus: false,
        active: true,
        workspace: twoFiles,
        recentPaths: ['/draft'],
        opening: false,
        request: null,
        error: null,
      })
      useCreationFilesStore.setState({
        drafts: {},
        activePath: null,
        renameNote: null,
      })
    })

    it('keeps per-file drafts across file switches and shows the unsaved consequence', async () => {
      vi.mocked(commands.readCreationFile)
        .mockResolvedValueOnce({
          status: 'ok',
          data: { kind: 'text', text: 'score contents', version: 'v1' },
        })
        .mockResolvedValueOnce({
          status: 'ok',
          data: { kind: 'text', text: 'note contents', version: 'n1' },
        })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(creationFileButton('public/score.js'))
      const editor = await findEditorWithText('score contents')
      editText(editor, 'score edited')
      expect(
        document.querySelectorAll('.creation-file-row .creation-dirty-dot')
          .length
      ).toBe(1)
      fireEvent.click(creationFileButton('public/notes.js'))
      await findEditorWithText('note contents')
      // Switching back restores the draft exactly, without re-reading disk.
      fireEvent.click(creationFileButton('public/score.js'))
      expect(await findEditorWithText('score edited')).toBeTruthy()
      expect(commands.readCreationFile).toHaveBeenCalledTimes(2)
      // The mode button's confirm shows the real discard consequence.
      fireEvent.click(
        screen.getByRole('button', { name: 'Return to performance mode' })
      )
      await waitFor(() =>
        expect(
          screen.getByText(
            'End testing, close test windows and projection, and discard 1 unsaved files or handoff tasks. Esc cancels.'
          )
        ).toBeInTheDocument()
      )
      // Esc cancels the switch and keeps the draft, run and windows.
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() =>
        expect(useCreationStore.getState().modePhase).toBe('idle')
      )
      expect(
        useCreationFilesStore.getState().drafts['public/score.js']?.text
      ).toBe('score edited')
    })

    it('resolves save conflicts through reload or an overwrite bound to the displayed version', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValue({
        status: 'ok',
        data: { kind: 'text', text: 'score contents', version: 'v1' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(creationFileButton('public/score.js'))
      editText(await findEditorWithText('score contents'), 'score edited')
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: 'external agent text', version: 'v2' },
      })
      vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
        status: 'error',
        error: { code: 'versionConflict', detail: 'public/score.js' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(
        await screen.findByText('The file changed on disk')
      ).toBeInTheDocument()
      // The draft is untouched while the choice is open.
      expect(editorWithText('score edited')).toBeInTheDocument()
      await creationFileAction('Reload from disk')
      await findEditorWithText('external agent text')
      expect(
        screen.queryByText('The file changed on disk')
      ).not.toBeInTheDocument()

      // After the reload the draft bases on v2. Editing and saving again
      // carries v2; the disk moved to v3, so the choice re-opens.
      editText(editorWithText('external agent text'), 'overwritten draft')
      vi.mocked(commands.saveCreationFile)
        .mockResolvedValueOnce({
          status: 'error',
          error: { code: 'versionConflict', detail: 'public/score.js' },
        })
        .mockResolvedValueOnce({
          status: 'error',
          error: { code: 'versionConflict', detail: 'public/score.js' },
        })
        .mockResolvedValueOnce({ status: 'ok', data: 'v5' })
      vi.mocked(commands.readCreationFile)
        .mockResolvedValueOnce({
          status: 'ok',
          data: { kind: 'text', text: 'newer external', version: 'v3' },
        })
        .mockResolvedValueOnce({
          status: 'ok',
          data: { kind: 'text', text: 'final external', version: 'v4' },
        })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText('The file changed on disk')
      // Overwrite binds to the displayed v3; the disk moving to v4 during
      // the attempt refuses that overwrite and re-opens the choice.
      fireEvent.click(
        screen.getByRole('button', { name: 'Overwrite and save' })
      )
      await waitFor(() =>
        expect(commands.saveCreationFile).toHaveBeenLastCalledWith(
          'first',
          'public/score.js',
          'overwritten draft',
          'v3'
        )
      )
      expect(
        await screen.findByText('The file changed on disk')
      ).toBeInTheDocument()
      expect(editorWithText('overwritten draft')).toBeInTheDocument()
      // Confirming again against the now-displayed v4 finally lands.
      fireEvent.click(
        screen.getByRole('button', { name: 'Overwrite and save' })
      )
      await waitFor(() =>
        expect(
          screen.queryByText('The file changed on disk')
        ).not.toBeInTheDocument()
      )
      expect(commands.saveCreationFile).toHaveBeenLastCalledWith(
        'first',
        'public/score.js',
        'overwritten draft',
        'v4'
      )
    })

    it('renames through the command boundary, keeps the draft and hints at external references', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValue({
        status: 'ok',
        data: { kind: 'text', text: 'score contents', version: 'v1' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(creationFileButton('public/score.js'))
      editText(await findEditorWithText('score contents'), 'score edited')
      await creationFileAction('Rename')
      const dialog = await screen.findByRole('dialog')
      expect(
        within(dialog).getByText(
          'Related code references may need an external agent to adjust.'
        )
      ).toBeInTheDocument()
      fireEvent.change(
        within(dialog).getByRole('textbox', {
          name: 'Path inside the project',
        }),
        { target: { value: 'public/renamed.js' } }
      )
      vi.mocked(commands.renameCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: 'public/renamed.js',
      })
      vi.mocked(commands.listCreationFiles).mockResolvedValueOnce({
        status: 'ok',
        data: [
          {
            path: 'public/renamed.js',
            kind: 'text',
            category: 'pages',
            size: 13,
          },
        ],
      })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }))
      await findEditorWithText('score edited')
      expect(commands.renameCreationFile).toHaveBeenCalledWith(
        'first',
        'public/score.js',
        'public/renamed.js',
        []
      )
      expect(creationFileButton('public/renamed.js')).toBeInTheDocument()
      expect(
        screen.queryByRole('treeitem', { name: 'public/score.js' })
      ).not.toBeInTheDocument()
      expect(screen.getByText(/File renamed\./)).toBeInTheDocument()
      expect(
        useCreationFilesStore.getState().drafts['public/renamed.js']?.text
      ).toBe('score edited')

      // Existing targets surface readable failures without touching disk.
      await creationFileAction('Rename')
      const retry = await screen.findByRole('dialog')
      fireEvent.change(
        within(retry).getByRole('textbox', { name: 'Path inside the project' }),
        { target: { value: 'public/taken.js' } }
      )
      vi.mocked(commands.renameCreationFile).mockResolvedValueOnce({
        status: 'error',
        error: { code: 'targetExists', detail: 'public/taken.js' },
      })
      fireEvent.click(within(retry).getByRole('button', { name: 'Rename' }))
      expect(
        await screen.findByText(
          'The target file already exists; nothing was overwritten.'
        )
      ).toBeInTheDocument()
    })

    it('saves the active draft with ⌘S and keeps read-only sources read-only', async () => {
      function KeyboardHarness() {
        useCommandKeyboard()
        return <CreationView />
      }
      vi.mocked(commands.readCreationFile).mockResolvedValue({
        status: 'ok',
        data: { kind: 'text', text: 'score contents', version: 'v1' },
      })
      const { rerender } = render(<KeyboardHarness />)
      fireEvent.click(creationFileButton('public/score.js'))
      editText(await findEditorWithText('score contents'), 'score edited')
      vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: 'v2',
      })
      fireEvent(
        window,
        new KeyboardEvent('keydown', {
          key: 's',
          code: 'KeyS',
          metaKey: true,
          bubbles: true,
        })
      )
      await waitFor(() =>
        expect(commands.saveCreationFile).toHaveBeenCalledWith(
          'first',
          'public/score.js',
          'score edited',
          'v1'
        )
      )

      // A clean draft can adopt an external disk change by reloading.
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: 'newer disk contents', version: 'v3' },
      })
      await creationFileAction('Reload from disk')
      await findEditorWithText('newer disk contents')

      useCreationStore.setState({
        workspace: {
          project: { ...first.project, identity: 'readonly', source: 'bundle' },
          files: [
            {
              path: 'public/score.js',
              kind: 'text',
              category: 'pages',
              size: 13,
            },
          ],
        },
      })
      rerender(<KeyboardHarness />)
      fireEvent.click(creationFileButton('public/score.js'))
      await screen.findByText('score contents')
      expect(
        screen.queryByRole('button', { name: 'Save' })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'Rename' })
      ).not.toBeInTheDocument()
      expect(
        screen.getByText('File reading · edits continue externally')
      ).toBeInTheDocument()
      expect(
        screen.queryByRole('button', { name: 'New file' })
      ).not.toBeInTheDocument()
    })
  })

  describe('creation manifest form (#158)', () => {
    const manifestWorkspace: CreationWorkspace = {
      project: first.project,
      files: [
        { path: 'manifest.json', kind: 'text', category: 'system', size: 400 },
        { path: 'public/score.js', kind: 'text', category: 'pages', size: 13 },
      ],
    }
    const diskManifest = JSON.stringify({
      schemaVersion: 1,
      id: 'inarticulate-iii',
      name: 'Inarticulate III',
      version: '1.0.1',
      scoreServer: {
        entry: 'server.js',
        workingDirectory: '.',
        performerPort: 6868,
        monitorPort: 6869,
        routes: { '/health': 'stub' },
      },
      roles: ['alpha'],
      audio: {
        defaultMode: 'internal',
        supportedModes: ['internal', 'external'],
        outputChannels: 2,
        synthdefs: ['supercollider/synthdefs/a.scsyndef'],
        scsynth: { sampleRate: 96000, blockSize: 64, audioBusChannels: 128 },
      },
    })

    beforeEach(() => {
      vi.clearAllMocks()
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe() {
            /* No jsdom layout. */
          }
          unobserve() {
            /* No observed element. */
          }
          disconnect() {
            /* No observer to disconnect. */
          }
        }
      )
      useSessionStore.setState({ sessionStatus: 'idle' })
      useCreationStore.setState({
        modePhase: 'idle',
        modePlan: null,
        modeError: null,
        hoverPaused: false,
        modePointerInside: false,
        restoreModeFocus: false,
        active: true,
        workspace: manifestWorkspace,
        recentPaths: ['/draft'],
        opening: false,
        request: null,
        error: null,
      })
      useCreationFilesStore.setState({
        drafts: {},
        activePath: null,
        renameNote: null,
      })
    })

    it('edits declarations through the form and saves disk output that preserves unknown fields', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: diskManifest, version: 'v1' },
      })
      vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: 'v2',
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      const name = (await screen.findByLabelText(
        'Work title'
      )) as HTMLInputElement
      expect(name.value).toBe('Inarticulate III')
      expect(
        screen.queryByRole('textbox', { name: 'manifest.json' })
      ).not.toBeInTheDocument()
      fireEvent.change(name, { target: { value: 'Renamed III' } })
      fireEvent.change(screen.getByLabelText('Performer port'), {
        target: { value: '6870' },
      })
      fireEvent.click(screen.getByRole('checkbox', { name: 'External' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() =>
        expect(commands.saveCreationFile).toHaveBeenCalledTimes(1)
      )
      const saveCall = vi.mocked(commands.saveCreationFile).mock.calls.at(0)
      if (!saveCall) throw new Error('saveCreationFile was not called')
      const [identity, path, text, version] = saveCall
      expect(identity).toBe('first')
      expect(path).toBe('manifest.json')
      expect(version).toBe('v1')
      const saved = JSON.parse(text)
      expect(saved.name).toBe('Renamed III')
      expect(saved.scoreServer.performerPort).toBe(6870)
      expect(saved.audio.supportedModes).toEqual(['internal'])
      // Unknown and unedited fields survive the form round-trip untouched.
      expect(saved.roles).toEqual(['alpha'])
      expect(saved.scoreServer.routes).toEqual({ '/health': 'stub' })
      expect(saved.audio.scsynth.sampleRate).toBe(96000)
      expect(saved.audio.scsynth.blockSize).toBe(64)
      expect(text.endsWith('\n')).toBe(true)
    })

    it('shows the save-gate rejection readably and keeps the draft dirty', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: diskManifest, version: 'v1' },
      })
      vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
        status: 'error',
        error: {
          code: 'manifestInvalid',
          detail:
            'audio.supportedModes must be a non-empty array of internal, external or none',
        },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      await screen.findByLabelText('Work title')
      fireEvent.click(screen.getByRole('checkbox', { name: 'Internal' }))
      fireEvent.click(screen.getByRole('checkbox', { name: 'External' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      expect(
        await screen.findByText(/failed save validation/i)
      ).toBeInTheDocument()
      expect(
        screen.getByText(/non-empty array of internal/)
      ).toBeInTheDocument()
      expect(
        useCreationFilesStore.getState().drafts['manifest.json']?.text
      ).toContain('"supportedModes": []')
    })

    it('falls back to the text view for non-object JSON and recovers once fixed', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: '{ not json', version: 'v1' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      expect(
        await screen.findByText(/not an editable JSON object/i)
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Text' }))
      const editor = screen.getByRole('textbox', {
        name: 'manifest.json',
      })
      expect(editorView(editor).state.doc.toString()).toBe('{ not json')
      editText(editor, diskManifest)
      fireEvent.click(screen.getByRole('button', { name: 'Form' }))
      expect(
        ((await screen.findByLabelText('Work title')) as HTMLInputElement).value
      ).toBe('Inarticulate III')
    })

    it('shares one draft across the form and text views', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: diskManifest, version: 'v1' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      fireEvent.change(await screen.findByLabelText('Work title'), {
        target: { value: 'Form edit' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Text' }))
      const editor = screen.getByRole('textbox', {
        name: 'manifest.json',
      })
      expect(editorView(editor).state.doc.toString()).toContain(
        '"name": "Form edit"'
      )
      editText(
        editor,
        editorView(editor).state.doc.toString().replace('"1.0.1"', '"1.0.2"')
      )
      fireEvent.click(screen.getByRole('button', { name: 'Form' }))
      expect(
        ((await screen.findByLabelText('Version')) as HTMLInputElement).value
      ).toBe('1.0.2')
      expect(
        ((await screen.findByLabelText('Work title')) as HTMLInputElement).value
      ).toBe('Form edit')
    })

    it('resolves manifest save conflicts through the shared reload-or-overwrite flow', async () => {
      vi.mocked(commands.readCreationFile)
        .mockResolvedValueOnce({
          status: 'ok',
          data: { kind: 'text', text: diskManifest, version: 'v1' },
        })
        .mockResolvedValueOnce({
          status: 'ok',
          data: {
            kind: 'text',
            text: JSON.stringify({
              ...JSON.parse(diskManifest),
              name: 'External edit',
            }),
            version: 'v9',
          },
        })
      vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
        status: 'error',
        error: { code: 'versionConflict', detail: 'manifest.json' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      fireEvent.change(await screen.findByLabelText('Work title'), {
        target: { value: 'Renamed III' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await screen.findByText('The file changed on disk')
      await creationFileAction('Reload from disk')
      expect(
        ((await screen.findByLabelText('Work title')) as HTMLInputElement).value
      ).toBe('External edit')
      const draft = useCreationFilesStore.getState().drafts['manifest.json']
      expect(draft?.conflict).toBeNull()
      expect(draft?.diskVersion).toBe('v9')
      expect(draft?.text).toBe(draft?.diskText)
    })

    it('flags non-integer numbers without snapping the field mid-keystroke', async () => {
      vi.mocked(commands.readCreationFile).mockResolvedValueOnce({
        status: 'ok',
        data: { kind: 'text', text: diskManifest, version: 'v1' },
      })
      render(
        <>
          <CreationView />
          <DesktopBar />
        </>
      )
      fireEvent.click(screen.getByRole('treeitem', { name: 'manifest.json' }))
      const port = (await screen.findByLabelText(
        'Performer port'
      )) as HTMLInputElement
      fireEvent.focus(port)
      fireEvent.change(port, { target: { value: '68a' } })
      expect(port.value).toBe('68a')
      expect(await screen.findByRole('alert')).toHaveTextContent(
        /whole number/i
      )
      expect(
        useCreationFilesStore.getState().drafts['manifest.json']?.text
      ).not.toContain('performerPort')
      fireEvent.blur(port)
      expect(port.value).toBe('')
    })
  })
})

it('exports a dragged file through its issued identity and project-relative path', () => {
  useCreationStore.setState({ workspace: first })
  render(<CreationView />)
  const row = screen.getByRole('treeitem', { name: 'public/score.js' })
  expect(row).toHaveAttribute('draggable', 'true')
  fireEvent.dragStart(row)
  expect(commands.dragCreationFile).toHaveBeenCalledExactlyOnceWith(
    'first',
    'public/score.js'
  )
})
