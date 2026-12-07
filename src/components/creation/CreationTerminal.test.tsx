import { confirm, message, open } from '@tauri-apps/plugin-dialog'
import { listen } from '@tauri-apps/api/event'
import { PhysicalPosition } from '@tauri-apps/api/dpi'
import { StrictMode } from 'react'
import { useCommandKeyboard } from '@/hooks/use-command-keyboard'
import { editorView, editText, findEditorWithText } from '@/test/text-editor'
import { seedCreationDraft } from '@/test/creation-files'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@/test/test-utils'
import { commands } from '@/lib/tauri-bindings'
import { handleFileDrag } from '@/lib/drag-drop'
import { useCreationStore } from '@/store/creation-store'
import { useCreationReadingStore } from '@/store/creation-reading-store'
import { useCreationFilesStore } from '@/store/creation-files-store'
import { useCreationTestStore } from '@/store/creation-test-store'
import { useCreationPendingStore } from '@/store/creation-pending-store'
import { useSessionStore } from '@/store/session-store'
import { useAssistantStore } from '@/store/assistant-store'
import { useAssistantHandoffStore } from '@/store/assistant-handoff-store'
import { modelProfileKey } from '@/lib/model-context-settings'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { AppToaster } from '@/components/shell/AppToaster'
import { toast } from 'sonner'
import {
  blockCreationTerminalOpen,
  endCreationTerminal,
  showCreationTerminal,
  useCreationTerminalStore,
} from '@/store/creation-terminal-store'
import { CreationModeButton } from './CreationModeButton'
import { CreationGitRestore } from './CreationGitRestore'
import { useGithubAuthStore } from './creation-github-data'
import { CreationView } from './CreationView'
import { QuitConfirmDialog } from '@/components/shell/QuitConfirmDialog'
import { AppShell } from '@/components/shell/AppShell'
import { requestQuit, useWindowStore } from '@/store/window-store'

const drawing: { text: string; color: unknown }[] = []
type Read = Awaited<ReturnType<typeof commands.readProjectTerminal>>
let deliver: ((value: Read) => void) | undefined
let pendingClose:
  | ((value: Awaited<ReturnType<typeof commands.closeProjectTerminal>>) => void)
  | undefined
let pendingFileSave:
  | ((value: Awaited<ReturnType<typeof commands.saveCreationFile>>) => void)
  | undefined
let pendingOpen:
  | ((value: Awaited<ReturnType<typeof commands.openProjectTerminal>>) => void)
  | undefined
let sequence = 0
let session = 0
let themeCss = ''
const initialRuntime = await commands.getCreationRuntime()
function currentWorkspace() {
  const workspace = useCreationStore.getState().workspace
  if (!workspace) throw new Error('No fixture workspace')
  return workspace
}
function applyTheme(theme: string) {
  document.documentElement.dataset.colorTheme = theme
  // jsdom has no browser stylesheet invalidation after repeated sheet replacement.
  // Resolve the shipped rule at the CSS system boundary, retaining literal samples below.
  const selector = theme === 'pond' ? ':root' : `[data-color-theme='${theme}']`
  const block =
    themeCss.slice(themeCss.indexOf(`${selector} {`)).split('}')[0] ?? ''
  for (const match of block.matchAll(
    /(--pnds-(?:terminal-[\w-]+|creation-inset|pill-hover)):\s*(#[0-9a-f]+);/g
  ))
    if (match[1] && match[2])
      document.documentElement.style.setProperty(match[1], match[2])
}
const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>()
const nav = () =>
  within(screen.getByRole('navigation', { name: 'Workspace reading views' }))
async function output(text: string) {
  await waitFor(() => expect(deliver).toBeDefined())
  await act(async () => {
    const send = deliver
    if (!send) throw new Error('No pending terminal read')
    deliver = undefined
    send({
      status: 'ok',
      data: {
        sessionId: `terminal-${session}`,
        sequence: ++sequence,
        bytes: [...new TextEncoder().encode(text)],
        eof: false,
        exitCode: null,
        error: null,
      },
    })
  })
}
async function endTerminalFromToolbar() {
  await userEvent.click(screen.getByRole('button', { name: 'End terminal' }))
  const dialog = await screen.findByRole('alertdialog', {
    name: 'End the Terminal?',
  })
  await userEvent.click(
    within(dialog).getByRole('button', { name: 'End terminal' })
  )
}
beforeEach(async () => {
  vi.clearAllMocks()
  useCreationStore.setState({ workspace: null })
  useWindowStore.getState().setQuitConfirmOpen(false)
  vi.mocked(commands.getCreationRuntime)
    .mockReset()
    .mockResolvedValue(initialRuntime)
  vi.mocked(confirm).mockReset().mockResolvedValue(false)
  vi.mocked(message).mockReset().mockResolvedValue('Cancel')
  vi.mocked(commands.beginProjectTerminalQuit)
    .mockReset()
    .mockResolvedValue({ status: 'ok', data: 1 })
  vi.mocked(commands.getProjectTerminalQuitOwner)
    .mockReset()
    .mockResolvedValue({ status: 'ok', data: null })
  vi.mocked(commands.finishProjectTerminalQuit)
    .mockReset()
    .mockResolvedValue({ status: 'ok', data: null })
  useAssistantStore.getState().syncWorkspace(null)
  vi.mocked(writeText).mockReset().mockResolvedValue(undefined)
  vi.mocked(commands.loadPreferences)
    .mockReset()
    .mockResolvedValue({
      status: 'ok',
      data: { theme: 'system', language: 'en' },
    })
  vi.mocked(commands.savePreferences)
    .mockReset()
    .mockResolvedValue({ status: 'ok', data: null })
  vi.mocked(commands.getProjectTerminalTaskContext)
    .mockReset()
    .mockResolvedValue({
      status: 'ok',
      data: {
        projectRoot: '/工程 with space',
        documentationRoot: '/Applications/PNDS.app/Contents/Resources/help/en',
        checkerPath: '/Applications/PNDS.app/Contents/MacOS/pnds',
      },
    })
  vi.mocked(commands.writeProjectTerminalTask).mockReset().mockResolvedValue({
    status: 'ok',
    data: '/工程 with space/.pnds-creation/current-task.md',
  })
  drawing.length = 0
  deliver = undefined
  pendingClose = undefined
  pendingOpen = undefined
  pendingFileSave = undefined
  sequence = 0
  session = 0
  useCreationReadingStore.getState().syncWorkspace(null)
  useCreationFilesStore.getState().clear()
  useCreationPendingStore.getState().reset(null)
  useCreationTestStore.setState({ expanded: false })
  useSessionStore.setState({ sessionStatus: 'idle', commandPending: false })
  useCreationStore.setState({
    active: true,
    modePlan: null,
    modeError: null,
    request: null,
    error: null,
    modePhase: 'idle',
    opening: false,
    workspace: {
      project: {
        identity: 'terminal-project',
        root: '/工程 with space',
        name: 'Score',
        source: 'folder',
      },
      files: [
        { path: 'README.md', category: 'system', kind: 'text', size: 10 },
      ],
    },
  })
  useCreationReadingStore.getState().syncWorkspace('terminal-project')
  themeCss = await readFile('src/theme-variables.css', 'utf8')
  applyTheme('pond')
  const bytes = await readFile('src/assets/project-terminal/ghostty-vt.wasm')
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength
        ),
    })
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {
        /* No browser layout in jsdom. */
      }
      disconnect() {
        /* No layout subscription. */
      }
    }
  )
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    function (this: HTMLCanvasElement) {
      let context = contexts.get(this)
      if (!context) {
        const target = {
          fillStyle: '',
          measureText: () => ({
            width: 8,
            actualBoundingBoxAscent: 10,
            actualBoundingBoxDescent: 3,
          }),
          fillText(text: string) {
            drawing.push({ text, color: target.fillStyle })
          },
        }
        context = new Proxy(target, {
          get(object, key) {
            return (
              Reflect.get(object, key) ??
              (() => {
                /* Canvas OS boundary. */
              })
            )
          },
        }) as unknown as CanvasRenderingContext2D
        contexts.set(this, context)
      }
      return context
    } as never
  )
  vi.mocked(commands.pollCreationChanges).mockImplementation(async () => ({
    status: 'ok',
    data: {
      files: currentWorkspace().files,
      changed: [],
      revision: 0,
    },
  }))
  vi.mocked(commands.readCreationFile).mockResolvedValue({
    status: 'error',
    error: { code: 'missing', detail: 'No file fixture' },
  })
  vi.mocked(commands.writeProjectTerminal).mockReset().mockResolvedValue({
    status: 'ok',
    data: null,
  })
  vi.mocked(commands.openProjectTerminal)
    .mockReset()
    .mockImplementation(async identity => ({
      status: 'ok',
      data: {
        id: `terminal-${++session}`,
        identity,
        state: 'running',
        exitCode: null,
      },
    }))
  vi.mocked(commands.getProjectTerminal).mockReset().mockResolvedValue({
    status: 'ok',
    data: null,
  })
  vi.mocked(commands.readProjectTerminal)
    .mockReset()
    .mockImplementation(
      () =>
        new Promise(resolve => {
          deliver = resolve
        })
    )
  vi.mocked(commands.closeProjectTerminal).mockReset().mockResolvedValue({
    status: 'ok',
    data: null,
  })
})
afterEach(async () => {
  pendingOpen?.({
    status: 'error',
    error: { code: 'failed', detail: 'Fixture cleanup' },
  })
  pendingFileSave?.({
    status: 'error',
    error: { code: 'io', detail: 'Fixture cleanup' },
  })
  pendingClose?.({ status: 'error', error: 'Fixture cleanup' })
  vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: null,
  })
  await act(async () => {
    useWindowStore.getState().setQuitConfirmOpen(false)
    await endCreationTerminal(
      useCreationTerminalStore.getState().identity ?? ''
    )
    if (useCreationTerminalStore.getState().hasSession)
      await endCreationTerminal(
        useCreationTerminalStore.getState().identity ?? ''
      )
  })
  cleanup()
  toast.dismiss()
  await new Promise(resolve => setTimeout(resolve, 0))
  for (const key of [...document.documentElement.style])
    if (
      key.startsWith('--pnds-terminal-') ||
      key === '--pnds-creation-inset' ||
      key === '--pnds-pill-hover'
    )
      document.documentElement.style.removeProperty(key)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('provides the terminal input directly without a separate saved-command form', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  const inputs = within(
    screen.getByRole('region', { name: 'Terminal' })
  ).getAllByRole('textbox')
  expect(inputs).toHaveLength(1)
  expect(inputs[0]).toHaveAccessibleName('Terminal input')
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
})

it('answers the OSC 7501 probe before DA1 and uses reported state when ending the terminal', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output('\x1b]7501;?')
  await output('\x07\x1b[c')
  await waitFor(() =>
    expect(commands.writeProjectTerminal).toHaveBeenCalledTimes(2)
  )
  const decoder = new TextDecoder()
  expect(
    vi
      .mocked(commands.writeProjectTerminal)
      .mock.calls.map(([, id, data]) => [
        id,
        decoder.decode(Uint8Array.from(data)),
      ])
  ).toEqual([
    ['terminal-1', '\x1b]7501;?\x1b\\'],
    ['terminal-1', '\x1b[?62;22c'],
  ])

  await output('\x1b]7501;state=working:app=claude-code\x1b\\')
  await userEvent.click(screen.getByRole('button', { name: 'End terminal' }))
  const dialog = within(
    await screen.findByRole('alertdialog', { name: 'End the Terminal?' })
  )
  expect(dialog.getByText(/still working/)).toBeVisible()
  expect(
    dialog.getByRole('button', { name: 'Return to Terminal' })
  ).toHaveFocus()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  await output('\x1b]7501;state=blocked:kind=permission:app=claude-code\x07')
  expect(dialog.getByText(/waiting for your approval or input/)).toBeVisible()
  await userEvent.click(
    dialog.getByRole('button', { name: 'Return to Terminal' })
  )
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()

  await output('\x1b]7501;state=done:app=claude-code\x07')
  await userEvent.click(screen.getByRole('button', { name: 'End terminal' }))
  const idle = within(
    await screen.findByRole('alertdialog', { name: 'End the Terminal?' })
  )
  expect(idle.getByText('Close the current terminal?')).toBeVisible()
  await userEvent.click(idle.getByRole('button', { name: 'End terminal' }))
  expect(await screen.findByText('Terminal ended')).toBeVisible()
  expect(useCreationTerminalStore.getState().activity).toBe('unknown')
})

it('shows reported activity in the terminal and keeps it visible on its workspace tab while away', async () => {
  render(<CreationView />)
  const tabs = nav()
  const terminal = tabs.getByRole('button', { name: 'Terminal' })
  await userEvent.click(terminal)
  await screen.findByText('Shell running')
  await output('\x1b]7501;state=working:app=codex\x07')
  expect(screen.getByText('Program working')).toBeVisible()
  await userEvent.click(
    tabs.getByRole('button', { name: 'PNDS creation assistant' })
  )
  expect(terminal).toHaveAccessibleDescription('Program working')

  await output('\x1b]7501;state=blocked:app=codex\x07')
  expect(terminal).toHaveAccessibleDescription('Waiting for your input')
  expect(terminal.querySelector('[data-activity]')).toHaveAttribute(
    'data-activity',
    'blocked'
  )
  expect(
    tabs.getByRole('button', { name: 'PNDS creation assistant' })
  ).toHaveAttribute('aria-pressed', 'true')
  await userEvent.click(terminal)
  const status = screen.getByText('Waiting for your input')
  expect(status).toBeVisible()
  expect(status).toHaveAttribute('title', 'Waiting for your input')
  await userEvent.click(
    screen.getByRole('button', { name: 'Search output (⌘F)' })
  )
  const header = status.closest('header')
  expect(header).toHaveAttribute('data-search-open', 'true')
  expect(header).toContainElement(
    screen.getByRole('searchbox', { name: 'Search terminal output' })
  )
  expect(screen.getByRole('button', { name: 'End terminal' })).toBeEnabled()
  await userEvent.keyboard('{Escape}')
  expect(screen.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus()
  expect(commands.openProjectTerminal).toHaveBeenCalledOnce()
  await output('\x1b]7501;state=done:app=codex\x07')
  expect(screen.getByText('Shell running')).toBeVisible()
  await userEvent.click(
    tabs.getByRole('button', { name: 'PNDS creation assistant' })
  )
  expect(terminal).not.toHaveAttribute('aria-description')
})

it('reconfirms a switch when the hidden terminal starts waiting after generic consent', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  const original = currentWorkspace()
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: {
      ...original,
      project: {
        ...original.project,
        root: '/replacement',
        identity: 'replacement-project',
      },
    },
  })
  let approve: ((value: boolean) => void) | undefined
  vi.mocked(confirm).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        approve = resolve
      })
  )
  vi.mocked(message).mockResolvedValueOnce('Return to Terminal')
  let switching: Promise<boolean> | undefined
  await act(async () => {
    switching = useCreationStore.getState().open('/replacement')
  })
  await waitFor(() => expect(approve).toBeDefined())
  await output('\x1b]7501;state=blocked:app=codex:kind=question\x07')
  await act(async () => {
    approve?.(true)
    expect(await switching).toBe(false)
  })
  expect(message).toHaveBeenCalledWith(
    expect.stringContaining('waiting for your approval or input'),
    expect.objectContaining({
      buttons: {
        yes: 'Return to Terminal',
        no: 'End and continue',
        cancel: 'Cancel',
      },
    })
  )
  expect(currentWorkspace()).toBe(original)
  expect(screen.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
})

it('adjusts an open Quit confirmation and lets the user return to the live terminal', async () => {
  render(
    <>
      <CreationView />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  await act(async () => requestQuit())
  const dialog = within(
    await screen.findByRole('alertdialog', {
      name: 'End the Terminal and Quit?',
    })
  )
  expect(dialog.getByRole('button', { name: 'End & Quit' })).toHaveFocus()
  await output('\x1b]7501;state=working:app=codex\x1b\\')
  expect(dialog.getByText(/still working/)).toBeVisible()
  const back = dialog.getByRole('button', { name: 'Return to Terminal' })
  expect(back).toHaveFocus()
  await userEvent.click(back)
  await waitFor(() =>
    expect(
      screen.getByRole('textbox', { name: 'Terminal input' })
    ).toHaveFocus()
  )
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.quitApp).not.toHaveBeenCalled()
})

it('expands search inside the header on mouse hover without moving input focus, and keeps filled or focused search open', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const input = screen.getByRole('textbox', { name: 'Terminal input' })
  const trigger = screen.getByRole('button', { name: 'Search output (⌘F)' })
  const header = trigger.closest('header')
  const canvas = document.querySelector('[data-project-terminal] canvas')
  expect(
    screen.queryByRole('searchbox', { name: 'Search terminal output' })
  ).not.toBeInTheDocument()
  await userEvent.hover(trigger)
  const search = screen.getByRole('searchbox', {
    name: 'Search terminal output',
  })
  const searchControl = screen.getByRole('search', {
    name: 'Search terminal output',
  })
  const searchGroup = within(searchControl)
  const expectInputOnly = () => {
    expect(searchGroup.queryByRole('button')).not.toBeInTheDocument()
    expect(searchGroup.queryByRole('status')).not.toBeInTheDocument()
  }
  expect(header).toContainElement(search)
  expect(input).toHaveFocus()
  expectInputOnly()
  await userEvent.hover(search)
  await userEvent.unhover(search)
  expect(
    screen.queryByRole('searchbox', { name: 'Search terminal output' })
  ).not.toBeInTheDocument()
  await userEvent.hover(trigger)
  await userEvent.click(search)
  await userEvent.unhover(search)
  expect(search).toHaveFocus()
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  fireEvent.change(search, { target: { value: ' ' } })
  expectInputOnly()
  fireEvent.change(search, { target: { value: 'wave' } })
  expectInputOnly()
  expect(await searchGroup.findByRole('status')).toHaveTextContent('0 / 0')
  expect(searchGroup.queryAllByRole('button')).toHaveLength(0)
  act(() => screen.getByRole('button', { name: 'End terminal' }).focus())
  expect(search).toHaveValue('wave')
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(searchControl)
  expect(search).toHaveFocus()
  expect(
    screen.queryByRole('button', { name: 'Close search (Escape)' })
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: 'Clear search' })
  ).not.toBeInTheDocument()
  await userEvent.clear(search)
  expect(search).toHaveFocus()
  expect(search).toHaveValue('')
  expectInputOnly()
  act(() => screen.getByRole('button', { name: 'End terminal' }).focus())
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  expect(
    screen.queryByRole('searchbox', { name: 'Search terminal output' })
  ).not.toBeInTheDocument()
  expect(document.querySelector('[data-project-terminal] canvas')).toBe(canvas)
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
})

it('sends Escape to the shell while terminal search is expanded by hover', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const input = screen.getByRole('textbox', { name: 'Terminal input' })
  const trigger = screen.getByRole('button', { name: 'Search output (⌘F)' })
  await userEvent.hover(trigger)
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  expect(input).toHaveFocus()

  await userEvent.keyboard('{Escape}')

  await waitFor(() =>
    expect(commands.writeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'terminal-1',
      [27]
    )
  )
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  expect(input).toHaveFocus()
})

it('opens terminal search by touch or keyboard while ignoring touch hover', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const trigger = screen.getByRole('button', { name: 'Search output (⌘F)' })
  fireEvent.pointerEnter(trigger, { pointerType: 'touch' })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await userEvent.pointer([
    { keys: '[TouchA>]', target: trigger },
    { keys: '[/TouchA]' },
  ])
  const search = screen.getByRole('searchbox', {
    name: 'Search terminal output',
  })
  expect(search).toHaveFocus()
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(trigger).toHaveAttribute('aria-expanded', 'false')
  act(() => trigger.focus())
  await userEvent.hover(trigger)
  expect(trigger).toHaveFocus()
  expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await userEvent.keyboard('{Enter}')
  expect(search).toHaveFocus()
})

it('searches retained terminal text with local shortcuts, live counts and no PTY input', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output(
    'ERROR alpha\r\nerror beta\r\n[a].* literal\r\n' +
      Array.from({ length: 45 }, (_, index) => `filler ${index}\r\n`).join('')
  )
  const input = screen.getByRole('textbox', { name: 'Terminal input' })
  fireEvent.keyDown(input, { key: 'f', code: 'KeyF', metaKey: true })
  const search = screen.getByRole('searchbox', {
    name: 'Search terminal output',
  })
  expect(search).toHaveFocus()
  await userEvent.type(search, 'error')
  expect(await screen.findByText('2 / 2')).toBeVisible()
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(screen.getByText('1 / 2')).toBeVisible()
  fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(search, { key: 'Enter', keyCode: 229 })
  expect(screen.getByText('1 / 2')).toBeVisible()
  fireEvent.keyDown(search, { key: 'Enter', shiftKey: true })
  expect(screen.getByText('2 / 2')).toBeVisible()
  await userEvent.click(
    screen.getByRole('button', { name: 'Previous match (Shift+Enter)' })
  )
  expect(screen.getByText('1 / 2')).toBeVisible()
  fireEvent.change(search, { target: { value: '[a].*' } })
  expect(await screen.findByText('1 / 1')).toBeVisible()
  const searchGroup = within(
    screen.getByRole('search', { name: 'Search terminal output' })
  )
  expect(searchGroup.queryAllByRole('button')).toHaveLength(0)
  await output('[a].* new output\r\n')
  expect(await screen.findByText('1 / 2')).toBeVisible()
  expect(
    searchGroup.getByRole('button', { name: 'Next match (Enter)' })
  ).toBeEnabled()
  expect(
    document.querySelector('[data-terminal-search-match="current"]')
  ).not.toBeNull()
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(
    screen.queryByRole('searchbox', { name: 'Search terminal output' })
  ).not.toBeInTheDocument()
  expect(input).toHaveFocus()
  expect(document.querySelector('[data-terminal-search-match]')).toBeNull()
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
})

it('clears search presentation while hidden and reuses the same terminal when returning', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output('find 中文 é 👩🏽‍💻\r\n')
  await userEvent.click(
    screen.getByRole('button', { name: 'Search output (⌘F)' })
  )
  const search = screen.getByRole('searchbox', {
    name: 'Search terminal output',
  })
  const searchGroup = within(
    screen.getByRole('search', { name: 'Search terminal output' })
  )
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    fireEvent.compositionStart(search)
    fireEvent.change(search, { target: { value: '中文 é 👩🏽‍💻' } })
    act(() => vi.advanceTimersByTime(300))
    expect(searchGroup.queryByRole('status')).not.toBeInTheDocument()
    expect(document.querySelector('[data-terminal-search-match]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
  fireEvent.compositionEnd(search)
  expect(await screen.findByText('1 / 1')).toBeVisible()
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  expect(document.querySelector('[data-terminal-search-match]')).toBeNull()
  await output('find 中文 é 👩🏽‍💻 again\r\n')
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('2 / 2')).toBeVisible()
  expect(
    screen.getByRole('searchbox', { name: 'Search terminal output' })
  ).toHaveFocus()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
})

it('opens a Cmd-clicked source location in the real editor without saving its draft or restarting the terminal', async () => {
  const path = 'public/score.js'
  const text = '// 潮汐\nconst wave = 1\n'
  const workspace = currentWorkspace()
  useCreationStore.setState({
    workspace: {
      ...workspace,
      files: [
        ...workspace.files,
        { path, kind: 'text', category: 'pages', size: 30 },
      ],
    },
  })
  seedCreationDraft(path, '// saved', 'v1')
  useCreationFilesStore.getState().edit(path, text)
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output('中 public/score.js:2:6\r\n')
  const canvas = document.querySelector('[data-project-terminal] canvas')
  if (!canvas) throw new Error('No terminal Canvas')
  await act(async () => {
    fireEvent.click(canvas, { clientX: 25, clientY: 1 })
  })
  expect(useCreationReadingStore.getState().view).toBe('terminal')
  fireEvent.click(canvas, { clientX: 25, clientY: 1, metaKey: true })
  const editor = await findEditorWithText(text)
  await waitFor(() =>
    expect(editorView(editor).state.selection.main.head).toBe(11)
  )
  expect(useCreationFilesStore.getState().activePath).toBe(path)
  expect(commands.saveCreationFile).not.toHaveBeenCalled()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  act(() =>
    useCreationStore.setState({
      workspace: { ...currentWorkspace(), files: workspace.files },
    })
  )
  await act(async () => {
    fireEvent.click(canvas, { clientX: 25, clientY: 1, metaKey: true })
  })
  expect(useCreationReadingStore.getState().view).toBe('terminal')
})

describe('native file drops into the terminal', () => {
  const position = new PhysicalPosition(80, 260)
  const elementFromPoint = vi.fn<typeof document.elementFromPoint>()
  const paths = ['/工程 with space/README.md']
  const written = () =>
    new TextDecoder().decode(
      Uint8Array.from(
        vi
          .mocked(commands.writeProjectTerminal)
          .mock.calls.flatMap(call => call[2])
      )
    )
  const drop = (files = paths) =>
    act(async () => handleFileDrag({ type: 'drop', paths: files, position }))
  const host = () => {
    const element = document.querySelector<HTMLElement>(
      '[data-creation-terminal-drop]'
    )
    if (!element) throw new Error('No terminal drop target')
    elementFromPoint.mockReturnValue(element.querySelector('canvas') ?? element)
    return element
  }
  const open = async () => {
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    return host()
  }
  beforeEach(() => {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: elementFromPoint,
    })
  })
  afterEach(() => {
    Reflect.deleteProperty(document, 'elementFromPoint')
  })

  it('pastes project and Finder paths through the real VT, highlights the target and restores input focus without Return', async () => {
    const target = await open()
    await output('\x1b[?2004h')
    screen.getByRole('button', { name: 'End terminal' }).focus()
    await handleFileDrag({ type: 'enter', paths, position })
    expect(target).toHaveAttribute('data-creation-terminal-drag-over')
    await handleFileDrag({ type: 'leave' })
    expect(target).not.toHaveAttribute('data-creation-terminal-drag-over')
    await handleFileDrag({ type: 'over', position })
    expect(target).toHaveAttribute('data-creation-terminal-drag-over')

    await drop([
      ...paths,
      "/Finder/另一个' $(printf injected).js",
      '/Finder/folder with space',
      '/dev/null/pnds-assistant-reference-unused',
    ])
    await waitFor(() =>
      expect(written()).toBe(
        "\x1b[200~'/工程 with space/README.md' '/Finder/另一个'\\'' $(printf injected).js' '/Finder/folder with space' \x1b[201~"
      )
    )
    expect(commands.writeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'terminal-1',
      expect.any(Array)
    )
    expect(target).not.toHaveAttribute('data-creation-terminal-drag-over')
    expect(
      screen.getByRole('textbox', { name: 'Terminal input' })
    ).toHaveFocus()
    expect(commands.importCreationResource).not.toHaveBeenCalled()
    expect(commands.openCreationProject).not.toHaveBeenCalled()
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  })

  it('consumes drops during opening and after ending without queuing them for a later shell', async () => {
    vi.mocked(commands.openProjectTerminal).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          pendingOpen = resolve
        })
    )
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await waitFor(() => expect(pendingOpen).toBeDefined())
    const target = host()
    await handleFileDrag({ type: 'over', position })
    expect(target).not.toHaveAttribute('data-creation-terminal-drag-over')
    await drop(['/Finder/score.pnds'])
    await act(async () => {
      pendingOpen?.({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
      pendingOpen = undefined
    })
    await screen.findByText('Shell running')
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    await endTerminalFromToolbar()
    await screen.findByText('Terminal ended')
    elementFromPoint.mockReturnValue(target)
    await drop(['/Finder/score.pnds'])
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    expect(commands.openCreationProject).not.toHaveBeenCalled()
    expect(commands.importCreationResource).not.toHaveBeenCalled()
  })

  it('rejects a stale identity or host, hidden views and a pending departure', async () => {
    const target = await open()
    target.dataset.creationTerminalDrop = 'old-project'
    await drop()
    target.dataset.creationTerminalDrop = 'terminal-project'
    const stale = document.createElement('div')
    stale.dataset.creationTerminalDrop = 'terminal-project'
    document.body.append(stale)
    elementFromPoint.mockReturnValue(stale)
    await drop()
    stale.remove()
    host()
    await userEvent.click(
      nav().getByRole('button', { name: 'PNDS creation assistant' })
    )
    await drop()
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    const release = blockCreationTerminalOpen()
    try {
      await drop()
      expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    } finally {
      release()
    }
    await drop()
    await waitFor(() => expect(written()).toBe("'/工程 with space/README.md' "))
  })

  it('does not paste while closing or after cleanup fails', async () => {
    await open()
    vi.mocked(commands.closeProjectTerminal).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          pendingClose = resolve
        })
    )
    vi.mocked(commands.getProjectTerminal).mockResolvedValue({
      status: 'ok',
      data: {
        id: 'terminal-1',
        identity: 'terminal-project',
        state: 'running',
        exitCode: null,
      },
    })
    await endTerminalFromToolbar()
    await screen.findByText('Ending terminal…')
    await drop()
    await act(async () => {
      pendingClose?.({ status: 'error', error: 'Cleanup failed' })
      pendingClose = undefined
    })
    await screen.findByRole('alert')
    await drop()
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
  })

  it.each(['eof', 'exited'] as const)('refuses drops after %s', async phase => {
    await open()
    await waitFor(() => expect(deliver).toBeDefined())
    await act(async () => {
      deliver?.({
        status: 'ok',
        data: {
          sessionId: 'terminal-1',
          sequence: ++sequence,
          bytes: [],
          eof: true,
          exitCode: phase === 'exited' ? 0 : null,
          error: null,
        },
      })
      deliver = undefined
    })
    await drop()
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
  })
})

async function offerTerminalPlan() {
  const config = { model: 'chosen', baseUrl: 'https://model.example/v1' }
  const key = modelProfileKey(config)
  useAssistantHandoffStore.setState({ items: {} })
  useAssistantStore.getState().syncWorkspace(null)
  useAssistantStore.getState().syncWorkspace('terminal-project')
  await useAssistantStore.getState().retryHistory()
  useAssistantStore.setState({
    configured: true,
    modelConfig: config,
    mode: 'discussion',
    phase: 'idle',
    historyState: 'ready',
    historyBusy: false,
    activeConversationId: 'current-plan-chat',
    messages: [
      {
        id: 'other-chat',
        role: 'user',
        text: 'OTHER CHAT SECRET',
        status: 'completed',
        sources: [],
        scope: 'project',
        contextServiceKey: key,
      },
      {
        id: 'current-plan-chat',
        role: 'assistant',
        text: 'Current discussion',
        status: 'completed',
        sources: [],
        scope: 'platform',
        contextMarker: { type: 'topic' },
      },
      {
        id: 'decision',
        role: 'assistant',
        text: 'Which ending?',
        status: 'completed',
        sources: [],
        scope: 'project',
        contextServiceKey: key,
        questions: [
          {
            id: 'ending',
            taskId: 'discussion-task',
            scope: { chatId: 'current-plan-chat', messageId: 'decision' },
            prompt: 'Which ending?',
            options: [
              {
                id: 'own',
                label: 'Independent ending',
                description: 'Other performers keep sounding.',
              },
              {
                id: 'all',
                label: 'UNSELECTED',
                description: 'UNSELECTED SECRET',
              },
            ],
            recommendedOptionId: 'all',
            status: 'answered',
            answer: { optionId: 'own', text: null },
          },
        ],
      },
      {
        id: 'terminal-plan',
        role: 'assistant',
        text: 'Implement independent endings in score.js. Preserve the 17-cent limit.',
        status: 'completed',
        sources: [],
        scope: 'project',
        contextServiceKey: key,
        activity: ['PRIVATE ACTIVITY'],
        reasoningContent: 'PRIVATE REASONING',
      },
    ],
  })
  useAssistantHandoffStore.getState().offer(
    'terminal-project',
    'terminal-plan',
    {
      reason: 'Choices resolved',
      intent: 'Implement independent endings',
      files: ['score.js'],
      acceptance: 'Ending one performer leaves another sounding.',
      plan: 'Implement independent endings in score.js. Preserve the 17-cent limit.',
      knownProblems: 'No automatic background sound.',
    },
    'discussion'
  )
}

it('hands only the current public plan to the existing terminal without typing into its CLI', async () => {
  await offerTerminalPlan()
  const taskPath = '/工程 with space/.pnds-creation/terminal-task-current.md'
  vi.mocked(commands.getProjectTerminalTaskContext).mockResolvedValue({
    status: 'ok',
    data: {
      projectRoot: '/工程 with space',
      documentationRoot:
        '/Applications/PNDS Tools.app/Contents/Resources/help/en',
      checkerPath: '/Applications/PNDS Tools.app/Contents/MacOS/pnds',
    },
  })
  vi.mocked(commands.writeProjectTerminalTask).mockResolvedValue({
    status: 'ok',
    data: taskPath,
  })
  seedCreationDraft('README.md', 'SAVED TEXT', 'v1')
  useCreationFilesStore.getState().edit('README.md', 'SECRET UNSAVED DRAFT')
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  await output('EXISTING CLI APPROVAL PROMPT\r\n')
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  await userEvent.click(
    screen.getByRole('button', { name: 'Hand off to terminal Agent' })
  )
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining(taskPath))
  )
  expect(screen.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
  const exported =
    vi.mocked(commands.writeProjectTerminalTask).mock.calls[0]?.[1] ?? ''
  expect(exported).toContain('Preserve the 17-cent limit.')
  expect(exported).toContain('score.js')
  expect(exported).toContain('Other performers keep sounding.')
  expect(exported).toContain('Ending one performer leaves another sounding.')
  expect(exported).toContain(
    '/Applications/PNDS Tools.app/Contents/Resources/help/en'
  )
  expect(exported).toContain(
    "'/Applications/PNDS Tools.app/Contents/MacOS/pnds' check '/工程 with space' --json"
  )
  for (const excluded of [
    'OTHER CHAT SECRET',
    'PRIVATE ACTIVITY',
    'PRIVATE REASONING',
    'UNSELECTED',
    'SECRET UNSAVED DRAFT',
  ])
    expect(exported).not.toContain(excluded)
  expect(commands.assistantModelTurn).not.toHaveBeenCalled()
  expect(commands.confirmCreationHandoff).not.toHaveBeenCalled()
  expect(commands.saveCreationFile).not.toHaveBeenCalled()
  expect(useCreationFilesStore.getState().drafts['README.md']?.text).toBe(
    'SECRET UNSAVED DRAFT'
  )
  expect(drawing.map(item => item.text).join('')).toContain(
    'EXISTING CLI APPROVAL PROMPT'
  )
})

it('requires a fresh explicit selection before handing an older displayed plan to the terminal', async () => {
  await offerTerminalPlan()
  const suggestion =
    useAssistantHandoffStore.getState().items['terminal-plan']?.suggestion
  if (!suggestion) throw new Error('No displayed plan fixture')
  useAssistantStore.setState(state => ({
    messages: [
      ...state.messages.map(message =>
        message.id === 'terminal-plan'
          ? {
              ...message,
              discussionPlan: { ...suggestion, plan: message.text },
            }
          : message
      ),
      {
        id: 'later-reply',
        role: 'assistant',
        text: 'A later ordinary answer.',
        scope: 'project',
        status: 'completed',
        sources: [],
        contextServiceKey: state.modelConfig
          ? modelProfileKey(state.modelConfig)
          : undefined,
      },
    ],
  }))
  render(<CreationView />)
  expect(
    screen.queryByRole('button', { name: 'Hand off to terminal Agent' })
  ).not.toBeInTheDocument()
  await userEvent.click(
    screen.getByRole('button', { name: 'Select this plan again' })
  )
  const handoff = await screen.findByRole('button', {
    name: 'Hand off to terminal Agent',
  })
  await waitFor(() => expect(handoff).toBeEnabled())
  await userEvent.click(handoff)
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('current-task.md')
    )
  )
  expect(commands.assistantModelTurn).not.toHaveBeenCalled()
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
})

it('keeps restored plan snapshots inert and refuses their stale terminal handoff callback', async () => {
  await offerTerminalPlan()
  useAssistantStore.setState({ historicalMessageIds: ['terminal-plan'] })
  render(<CreationView />)
  expect(
    screen.queryByRole('button', { name: 'Hand off to terminal Agent' })
  ).not.toBeInTheDocument()
  await act(async () =>
    useAssistantStore.getState().handoffToTerminal('terminal-plan')
  )
  expect(commands.getProjectTerminalTaskContext).not.toHaveBeenCalled()
  expect(commands.writeProjectTerminalTask).not.toHaveBeenCalled()
  expect(writeText).not.toHaveBeenCalled()
  expect(commands.openProjectTerminal).not.toHaveBeenCalled()
})

it.each(['context', 'file', 'clipboard'] as const)(
  'keeps the current plan and retries a %s handoff failure without typing',
  async failure => {
    await offerTerminalPlan()
    if (failure === 'context')
      vi.mocked(commands.getProjectTerminalTaskContext).mockResolvedValueOnce({
        status: 'error',
        error: 'local checker missing',
      })
    if (failure === 'file')
      vi.mocked(commands.writeProjectTerminalTask).mockResolvedValueOnce({
        status: 'error',
        error: 'task file publication failed',
      })
    if (failure === 'clipboard')
      vi.mocked(writeText).mockRejectedValueOnce(
        new Error('clipboard temporarily unavailable')
      )
    render(
      <>
        <CreationView />
        <AppToaster />
      </>
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Hand off to terminal Agent' })
    )
    expect(
      await screen.findByText(
        'Could not prepare terminal instructions. Try again.'
      )
    ).toBeVisible()
    expect(commands.openProjectTerminal).not.toHaveBeenCalled()
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    if (failure !== 'clipboard') expect(writeText).not.toHaveBeenCalled()
    expect(
      screen.getByText('Preserve the 17-cent limit.', { exact: false })
    ).toBeVisible()
    await userEvent.click(
      screen.getByRole('button', { name: 'Hand off to terminal Agent' })
    )
    expect(await screen.findByText('Shell running')).toBeVisible()
    expect(
      await screen.findByText(
        'Task instructions copied. Paste them when your CLI is ready.'
      )
    ).toBeVisible()
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    expect(commands.assistantModelTurn).not.toHaveBeenCalled()
  }
)

it('keeps a newer same-project handoff busy when an old chat result arrives late', async () => {
  await offerTerminalPlan()
  const config = useAssistantStore.getState().modelConfig
  if (!config) throw new Error('No configured model fixture')
  const key = modelProfileKey(config)
  useAssistantStore.setState(state => ({
    conversationTitles: {
      'current-plan-chat': 'Plan A',
      'plan-b-chat': 'Plan B',
    },
    messages: [
      ...state.messages,
      {
        id: 'plan-b-chat',
        role: 'assistant',
        text: 'Second discussion',
        status: 'completed',
        scope: 'platform',
        sources: [],
        contextMarker: { type: 'topic' },
      },
      {
        id: 'terminal-plan-b',
        role: 'assistant',
        text: 'Implement only the second plan in second.js.',
        status: 'completed',
        scope: 'project',
        sources: [],
        contextServiceKey: key,
      },
    ],
  }))
  useAssistantHandoffStore.getState().offer(
    'terminal-project',
    'terminal-plan-b',
    {
      reason: 'Ready',
      intent: 'Implement the second plan',
      knownProblems: 'None.',
      files: ['second.js'],
      acceptance: 'The second plan works independently.',
      plan: 'Implement only the second plan in second.js.',
    },
    'discussion'
  )
  type Context = Awaited<
    ReturnType<typeof commands.getProjectTerminalTaskContext>
  >
  const finish: ((value: Context) => void)[] = []
  vi.mocked(commands.getProjectTerminalTaskContext).mockImplementation(
    () => new Promise(resolve => finish.push(resolve))
  )
  vi.mocked(commands.writeProjectTerminalTask).mockResolvedValue({
    status: 'ok',
    data: '/工程 with space/.pnds-creation/second-task.md',
  })
  render(<CreationView />)
  await userEvent.click(
    screen.getByRole('button', { name: 'Hand off to terminal Agent' })
  )
  await waitFor(() => expect(finish).toHaveLength(1))
  await userEvent.click(screen.getByRole('button', { name: 'Chats' }))
  await userEvent.click(
    within(screen.getByRole('dialog', { name: 'Chats' })).getByRole('button', {
      name: 'Plan B',
    })
  )
  const second = screen.getByRole('button', {
    name: 'Hand off to terminal Agent',
  })
  expect(second).toBeEnabled()
  await userEvent.click(second)
  await waitFor(() => expect(finish).toHaveLength(2))
  const context: Context = {
    status: 'ok',
    data: {
      projectRoot: '/工程 with space',
      documentationRoot: '/Applications/PNDS.app/Contents/Resources/help/en',
      checkerPath: '/Applications/PNDS.app/Contents/MacOS/pnds',
    },
  }
  await act(async () => finish[0]?.(context))
  expect(second).toBeDisabled()
  expect(writeText).not.toHaveBeenCalled()
  expect(commands.writeProjectTerminalTask).not.toHaveBeenCalled()
  await act(async () => finish[1]?.(context))
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('second-task.md')
    )
  )
  expect(
    vi.mocked(commands.writeProjectTerminalTask).mock.calls[0]?.[1]
  ).toContain('Implement only the second plan')
  expect(
    vi.mocked(commands.writeProjectTerminalTask).mock.calls[0]?.[1]
  ).not.toContain('17-cent')
})

it.each([
  'project revised',
  'project removed',
  'material revised',
  'material removed',
] as const)(
  'rejects the handoff before copying when its selected reference is %s during file export',
  async change => {
    await offerTerminalPlan()
    const version = 'a'.repeat(64)
    const page = {
      text: 'SELECTED SAVED REFERENCE',
      offset: 0,
      endOffset: 24,
      totalCharacters: 24,
      nextOffset: null,
      startLine: 1,
      endLine: 1,
    }
    const material = {
      id: 'selected-material',
      name: 'Pattern.js',
      version,
      size: 24,
      totalCharacters: 24,
    }
    const file = { path: 'score.js', version, bytes: 24, reason: null }
    vi.mocked(commands.assistantProjectInventory).mockResolvedValue({
      status: 'ok',
      data: { files: [file], fingerprint: 'saved-reference' },
    })
    vi.mocked(commands.listCreationMaterials).mockResolvedValue({
      status: 'ok',
      data: [material],
    })
    useAssistantStore.setState(state => ({
      messages: state.messages.map(message =>
        message.id === 'terminal-plan'
          ? {
              ...message,
              sources: [
                {
                  docId: 'selected-reference',
                  sectionId: 'L1',
                  title: 'Pattern.js:1',
                  locale: 'en' as const,
                  format: 'plainText' as const,
                  version,
                  ...(change.startsWith('project')
                    ? { project: { ...page, path: 'score.js', version } }
                    : { material: { ...page, material } }),
                },
              ],
            }
          : message
      ),
    }))
    type Written = Awaited<ReturnType<typeof commands.writeProjectTerminalTask>>
    let finish: ((value: Written) => void) | undefined
    vi.mocked(commands.writeProjectTerminalTask).mockImplementation(
      () =>
        new Promise(resolve => {
          finish = resolve
        })
    )
    render(
      <>
        <CreationView />
        <AppToaster />
      </>
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Hand off to terminal Agent' })
    )
    await waitFor(() => expect(finish).toBeDefined())
    if (change.startsWith('project'))
      vi.mocked(commands.assistantProjectInventory).mockResolvedValue({
        status: 'ok',
        data: {
          files: change.endsWith('removed')
            ? []
            : [{ ...file, version: 'b'.repeat(64) }],
          fingerprint: 'changed-reference',
        },
      })
    else
      vi.mocked(commands.listCreationMaterials).mockResolvedValue({
        status: 'ok',
        data: change.endsWith('removed')
          ? []
          : [{ ...material, version: 'b'.repeat(64) }],
      })
    await act(async () =>
      finish?.({
        status: 'ok',
        data: '/工程 with space/.pnds-creation/unsubmitted-task.md',
      })
    )
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Hand off to terminal Agent' })
      ).toBeEnabled()
    )
    expect(writeText).not.toHaveBeenCalled()
    expect(commands.openProjectTerminal).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('textbox', { name: 'Terminal input' })
    ).not.toBeInTheDocument()
    expect(commands.assistantModelTurn).not.toHaveBeenCalled()
    expect(
      await screen.findByText(
        'Could not prepare terminal instructions. Try again.'
      )
    ).toBeVisible()
    expect(
      await screen.findByText(
        'The project scope changed. Review it again before sending.'
      )
    ).toBeVisible()
  }
)

it('opens one real terminal only on request and preserves its output across workspace views', async () => {
  render(<CreationView />)
  expect(commands.openProjectTerminal).not.toHaveBeenCalled()
  expect(screen.queryByLabelText('Terminal input')).not.toBeInTheDocument()
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  const input = screen.getByRole('textbox', { name: 'Terminal input' })
  expect(input).toHaveFocus()
  await output('SAVED TERMINAL OUTPUT\r\n')
  await waitFor(() =>
    expect(drawing.map(item => item.text).join('')).toContain(
      'SAVED TERMINAL OUTPUT'
    )
  )
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  expect(input).not.toBeVisible()
  await userEvent.click(screen.getByRole('treeitem', { name: 'README.md' }))
  await userEvent.click(nav().getByRole('button', { name: 'Version history' }))
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(
    screen.getByLabelText('Terminal input', { selector: 'textarea' })
  ).toBe(input)
  expect(input).toHaveFocus()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  fireEvent.keyDown(input, { key: 'c', code: 'KeyC', ctrlKey: true })
  await waitFor(() =>
    expect(commands.writeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'terminal-1',
      [3]
    )
  )
  const retiredRead = deliver
  await endTerminalFromToolbar()
  expect(await screen.findByText('Terminal ended')).toBeVisible()
  expect(
    screen.queryByLabelText('Terminal input', { selector: 'textarea' })
  ).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(2)
  if (!retiredRead) throw new Error('No retired read')
  await act(async () =>
    retiredRead({
      status: 'ok',
      data: {
        sessionId: 'terminal-1',
        sequence: 99,
        bytes: [...new TextEncoder().encode('LATE OLD OUTPUT')],
        eof: true,
        exitCode: 8,
        error: null,
      },
    })
  )
  expect(screen.getByText('Shell running')).toBeVisible()
  expect(drawing.map(item => item.text).join('')).not.toContain(
    'LATE OLD OUTPUT'
  )
})

it('finishes a slow open without stealing focus or drawing after the user switches views', async () => {
  let complete!: (
    value: Awaited<ReturnType<typeof commands.openProjectTerminal>>
  ) => void
  vi.mocked(commands.openProjectTerminal).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await waitFor(() => expect(complete).toBeDefined())
  const discussion = nav().getByRole('button', {
    name: 'PNDS creation assistant',
  })
  await userEvent.click(discussion)
  await act(async () =>
    complete({
      status: 'ok',
      data: {
        id: 'terminal-0',
        identity: 'terminal-project',
        state: 'running',
        exitCode: null,
      },
    })
  )
  const input = document.querySelector('textarea[aria-label="Terminal input"]')
  expect(input).not.toHaveFocus()
  expect(discussion).toHaveFocus()
  const frames = vi.spyOn(globalThis, 'requestAnimationFrame')
  await output('BACKGROUND OUTPUT\r\n')
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(frames).not.toHaveBeenCalled()
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(input).toHaveFocus()
  await waitFor(() =>
    expect(drawing.map(item => item.text).join('')).toContain(
      'BACKGROUND OUTPUT'
    )
  )
})

const paletteCases = [
  [
    'pond',
    '#f3f6f8',
    '#252b30',
    [
      '#252b30',
      '#aa3f48',
      '#376d4b',
      '#7c601c',
      '#285e9d',
      '#815184',
      '#236f77',
      '#d5dbe0',
      '#64717b',
      '#b34d53',
      '#3b7850',
      '#876820',
      '#326eae',
      '#905f92',
      '#2c7980',
      '#fbfcfd',
    ],
  ],
  [
    'sand',
    '#f4f0e8',
    '#2c2924',
    [
      '#2c2924',
      '#a6433c',
      '#486a3e',
      '#7c5b1d',
      '#34618c',
      '#80557a',
      '#326c70',
      '#d8d0c4',
      '#73695e',
      '#ae4640',
      '#4d7341',
      '#87651d',
      '#3b6d96',
      '#875c80',
      '#357376',
      '#fffcf6',
    ],
  ],
  [
    'stage',
    '#1c2420',
    '#dce4de',
    [
      '#111713',
      '#dc8a88',
      '#9cc297',
      '#d8bd7f',
      '#91b2e4',
      '#c6a0cf',
      '#88c3c3',
      '#c5cec7',
      '#8c9b90',
      '#e7a39d',
      '#b2d2a7',
      '#e4cd98',
      '#a8c5ee',
      '#d9b7de',
      '#a4d7d2',
      '#f0f3ef',
    ],
  ],
  [
    'brutal',
    '#fffcf2',
    '#1f1f1d',
    [
      '#1f1f1d',
      '#bb2938',
      '#24633c',
      '#805600',
      '#194b9b',
      '#853f91',
      '#006b73',
      '#d6d2c7',
      '#68655c',
      '#c83f4a',
      '#307b48',
      '#906200',
      '#2864b1',
      '#9850a2',
      '#007d84',
      '#ffffff',
    ],
  ],
] as const
const rgb = (hex: string) =>
  `rgb(${parseInt(hex.slice(1, 3), 16)}, ${parseInt(hex.slice(3, 5), 16)}, ${parseInt(hex.slice(5, 7), 16)})`
it.each(paletteCases)(
  'updates an open %s terminal when the App theme changes',
  async (theme, background, foreground, ansi) => {
    applyTheme(theme)
    expect(
      getComputedStyle(document.documentElement)
        .getPropertyValue('--pnds-terminal-foreground')
        .trim()
    ).toBe(foreground)
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    const colors = ansi
      .map(
        (_, index) =>
          `\x1b[${index < 8 ? 30 + index : 90 + index - 8}m${String.fromCharCode(65 + index)}`
      )
      .join('')
    await output(`\x1b[0mZ${colors}\x1b[38;2;1;2;3mX`)
    const expectPaint = (text: string, color: string) =>
      expect(
        [...drawing].reverse().find(item => item.text === text)?.color
      ).toBe(color)
    const expectPalette = (foreground: string, ansi: readonly string[]) => {
      expectPaint('Z', rgb(foreground))
      ansi.forEach((color, index) =>
        expectPaint(String.fromCharCode(65 + index), rgb(color))
      )
      expectPaint('X', 'rgb(1, 2, 3)')
    }
    await waitFor(() => expectPalette(foreground, ansi))
    const canvas = document.querySelector('[data-project-terminal]')
    expect(canvas).toHaveStyle({ background })
    const terminal = screen.getByRole('region', { name: 'Terminal' })
    const [nextTheme, nextBackground, nextForeground, nextAnsi] =
      theme === 'stage' ? paletteCases[0] : paletteCases[2]
    const terminalInput = within(terminal).getByRole('textbox', {
      name: 'Terminal input',
    })
    expect(terminalInput).toHaveFocus()

    drawing.length = 0
    applyTheme(nextTheme)
    await waitFor(() => {
      expectPalette(nextForeground, nextAnsi)
      expect(canvas).toHaveStyle({ background: nextBackground })
    })
    expect(terminalInput).toHaveFocus()
    // Chrome inherits its variables from the current App theme.
    for (const name of [
      '--pnds-terminal-background',
      '--pnds-creation-inset',
    ]) {
      expect(terminal.style.getPropertyValue(name)).toBe('')
    }

    await userEvent.click(
      nav().getByRole('button', { name: 'PNDS creation assistant' })
    )
    drawing.length = 0
    applyTheme(theme)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    expect(document.querySelector('[data-project-terminal]')).toBe(canvas)
    await waitFor(() => {
      expectPalette(foreground, ansi)
      expect(canvas).toHaveStyle({ background })
    })
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
    expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
    await endTerminalFromToolbar()
    await screen.findByText('Terminal ended')
    await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
    await screen.findByText('Shell running')
    expect(document.querySelector('[data-project-terminal]')).toHaveStyle({
      background,
    })
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(2)
  }
)

it.each(['running', 'exited', null] as const)(
  'ends the exact native conflict owner (%s) after a frontend identity refresh and explicitly reopens the current terminal',
  async state => {
    vi.mocked(commands.openProjectTerminal).mockResolvedValueOnce({
      status: 'error',
      error: {
        code: 'conflict',
        identity: 'previous-project',
        id: 'previous-terminal',
        state,
        exitCode: state === 'exited' ? 7 : null,
        detail: "End the previous project's terminal first",
      },
    })
    vi.mocked(commands.getProjectTerminal).mockResolvedValue({
      status: 'error',
      error: 'The project terminal belongs to another project',
    })
    try {
      render(<CreationView />)
      await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
      await waitFor(() =>
        expect(useCreationTerminalStore.getState().phase).toBe('error')
      )
      expect(useCreationTerminalStore.getState().identity).toBe(
        'previous-project'
      )
      expect(commands.getProjectTerminal).not.toHaveBeenCalled()
      expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
      await endTerminalFromToolbar()
      await waitFor(() =>
        expect(useCreationTerminalStore.getState().error).toBeNull()
      )
      expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
        'previous-project',
        'previous-terminal'
      )
      expect(useCreationTerminalStore.getState().hasSession).toBe(false)
      await userEvent.click(
        screen.getByRole('button', { name: 'Open terminal' })
      )
      expect(await screen.findByText('Shell running')).toBeVisible()
      expect(useCreationTerminalStore.getState().identity).toBe(
        'terminal-project'
      )
    } finally {
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: null,
      })
    }
  }
)

it('retains a conflicting native owner after cleanup fails and retries that exact owner', async () => {
  vi.mocked(commands.openProjectTerminal).mockResolvedValueOnce({
    status: 'error',
    error: {
      code: 'conflict',
      identity: 'previous-project',
      id: 'previous-terminal',
      state: null,
      exitCode: null,
      detail: "End the previous project's terminal first",
    },
  })
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'error',
    error: 'The project terminal belongs to another project',
  })
  vi.mocked(commands.closeProjectTerminal).mockResolvedValueOnce({
    status: 'error',
    error: 'Managed job is still running',
  })
  try {
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await waitFor(() =>
      expect(useCreationTerminalStore.getState().phase).toBe('error')
    )
    await endTerminalFromToolbar()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Managed job is still running'
    )
    expect(useCreationTerminalStore.getState()).toMatchObject({
      identity: 'previous-project',
      sessionId: 'previous-terminal',
      hasSession: true,
    })
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
    await endTerminalFromToolbar()
    await waitFor(() =>
      expect(useCreationTerminalStore.getState().hasSession).toBe(false)
    )
    expect(vi.mocked(commands.closeProjectTerminal).mock.calls).toEqual([
      ['previous-project', 'previous-terminal'],
      ['previous-project', 'previous-terminal'],
    ])
  } finally {
    vi.mocked(commands.getProjectTerminal).mockResolvedValue({
      status: 'ok',
      data: null,
    })
  }
})

it('keeps native startup ownership available for explicit cleanup and retries a failed end', async () => {
  vi.mocked(commands.openProjectTerminal).mockResolvedValueOnce({
    status: 'error',
    error: {
      code: 'failed',
      detail: 'Shell startup failed; cleanup unconfirmed',
    },
  })
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: {
      id: 'failed-owner',
      identity: 'terminal-project',
      state: 'exited',
      exitCode: 127,
    },
  })
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Shell startup failed; cleanup unconfirmed'
  )
  expect(screen.queryByText('Shell running')).not.toBeInTheDocument()
  vi.mocked(commands.closeProjectTerminal).mockResolvedValueOnce({
    status: 'error',
    error: 'Managed job is still running',
  })
  await endTerminalFromToolbar()
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Managed job is still running'
  )
  expect(
    screen.queryByRole('button', { name: 'Open terminal' })
  ).not.toBeInTheDocument()
  await endTerminalFromToolbar()
  expect(await screen.findByText('Terminal ended')).toBeVisible()
  expect(commands.closeProjectTerminal).toHaveBeenLastCalledWith(
    'terminal-project',
    'failed-owner'
  )
  await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
})

it('reports a resource failure and retries only when explicitly opened', async () => {
  vi.mocked(fetch).mockResolvedValueOnce({
    ok: false,
    status: 404,
    statusText: 'Missing asset',
  } as Response)
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Failed to fetch WASM'
  )
  expect(commands.openProjectTerminal).not.toHaveBeenCalled()
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(commands.openProjectTerminal).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
})

it('distinguishes output EOF, actual exit and explicit managed-job cleanup', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: {
      identity: 'terminal-project',
      id: 'terminal-1',
      state: 'running',
      exitCode: null,
    },
  })
  await act(async () => {
    if (!deliver) throw new Error('No pending terminal read')
    deliver({
      status: 'ok',
      data: {
        sessionId: 'terminal-1',
        sequence: ++sequence,
        bytes: [],
        eof: true,
        exitCode: null,
        error: null,
      },
    })
  })
  expect(
    await screen.findByText('Output ended; shell exit not confirmed')
  ).toBeVisible()
  expect(screen.getByRole('button', { name: 'End terminal' })).toBeEnabled()
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: {
      identity: 'terminal-project',
      id: 'terminal-1',
      state: 'exited',
      exitCode: 7,
    },
  })
  expect(
    await screen.findByText(
      'Shell exited (7); end terminal to release managed jobs'
    )
  ).toBeVisible()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  await endTerminalFromToolbar()
  expect(await screen.findByText('Terminal ended')).toBeVisible()
})

it.each(['bundle', 'utility', 'readOnlyFolder'] as const)(
  'offers no terminal for a %s project',
  source => {
    const workspace = currentWorkspace()
    useCreationStore.setState({
      workspace: { ...workspace, project: { ...workspace.project, source } },
    })
    render(<CreationView />)
    expect(
      screen.queryByRole('button', { name: 'Terminal' })
    ).not.toBeInTheDocument()
    expect(commands.openProjectTerminal).not.toHaveBeenCalled()
  }
)

function KeyboardWorkspace() {
  useCommandKeyboard()
  return <CreationView />
}
it('keeps App save and console chords out of PTY input while preserving terminal control keys', async () => {
  seedCreationDraft('README.md', '# Original', 'readme-v1')
  useCreationFilesStore.getState().edit('README.md', '# Unsaved draft')
  useCreationFilesStore.getState().setActivePath('README.md')
  vi.mocked(commands.saveCreationFile).mockResolvedValueOnce({
    status: 'ok',
    data: 'readme-v2',
  })
  render(<KeyboardWorkspace />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const input = screen.getByLabelText('Terminal input', {
    selector: 'textarea',
  })
  fireEvent.keyDown(input, { key: 's', code: 'KeyS', metaKey: true })
  await waitFor(() =>
    expect(commands.saveCreationFile).toHaveBeenCalledWith(
      'terminal-project',
      'README.md',
      '# Unsaved draft',
      'readme-v1'
    )
  )
  fireEvent.keyDown(input, { key: '`', code: 'Backquote', metaKey: true })
  await waitFor(() => expect(commands.toggleCreationConsole).toHaveBeenCalled())
  expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'd', code: 'KeyD', ctrlKey: true })
  await waitFor(() =>
    expect(commands.writeProjectTerminal).toHaveBeenLastCalledWith(
      'terminal-project',
      'terminal-1',
      [4]
    )
  )
})

it('adopts CLI saved changes through the watcher while retaining the author draft and manual runtime boundary', async () => {
  const clean = 'public/clean.js',
    dirty = 'public/dirty.js'
  const workspace = currentWorkspace()
  useCreationStore.setState({
    workspace: {
      ...workspace,
      files: [clean, dirty].map(path => ({
        path,
        kind: 'text',
        category: 'pages',
        size: 10,
      })),
    },
  })
  useSessionStore.setState({
    sessionStatus: 'ready',
    sessionProjectPath: workspace.project.root,
  })
  let changed = false
  vi.mocked(commands.pollCreationChanges).mockImplementation(async () => ({
    status: 'ok',
    data: {
      files: currentWorkspace().files,
      changed: changed ? [clean, dirty] : [],
      revision: changed ? 1 : 0,
    },
  }))
  vi.mocked(commands.readCreationFile).mockImplementation(
    async (_identity, path) => ({
      status: 'ok',
      data: {
        kind: 'text',
        text: changed
          ? path === clean
            ? 'CLI saved clean'
            : 'CLI saved dirty'
          : 'Original text',
        version: changed ? 'v2' : 'v1',
      },
    })
  )
  let shellInput = ''
  vi.mocked(commands.writeProjectTerminal).mockImplementation(
    async (_identity, _id, bytes) => {
      shellInput += new TextDecoder().decode(Uint8Array.from(bytes))
      if (shellInput.includes('fixture-edit\r')) changed = true
      return { status: 'ok', data: null }
    }
  )
  render(<CreationView />)
  await userEvent.click(screen.getByRole('treeitem', { name: clean }))
  await findEditorWithText('Original text')
  await userEvent.click(screen.getByRole('treeitem', { name: dirty }))
  editText(
    await screen.findByRole('textbox', { name: dirty }),
    'Author unsaved draft'
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const input = screen.getByLabelText('Terminal input', {
    selector: 'textarea',
  })
  fireEvent.paste(input, { clipboardData: { getData: () => 'fixture-edit' } })
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' })
  await waitFor(() => expect(changed).toBe(true))
  await waitFor(
    () =>
      expect(screen.getAllByLabelText('Disk changed').length).toBeGreaterThan(
        0
      ),
    { timeout: 2000 }
  )
  expect(
    screen.getByRole('dialog', { name: 'The file changed on disk' })
  ).toHaveTextContent('CLI saved dirty')
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await userEvent.click(screen.getByRole('treeitem', { name: clean }))
  expect(await findEditorWithText('CLI saved clean')).toBeVisible()
  await userEvent.click(screen.getByRole('treeitem', { name: dirty }))
  expect(await findEditorWithText('Author unsaved draft')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  expect(commands.saveCreationFile).not.toHaveBeenCalled()
  expect(commands.startCreationProject).not.toHaveBeenCalled()
  expect(commands.compileCreationSynthdefs).not.toHaveBeenCalled()
  expect(commands.confirmCreationGitRecord).not.toHaveBeenCalled()
})

it('survives StrictMode effect replay without a duplicate session or output reader', async () => {
  render(
    <StrictMode>
      <CreationView />
    </StrictMode>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output('STRICT MODE OUTPUT')
  await waitFor(() =>
    expect(drawing.map(item => item.text).join('')).toContain(
      'STRICT MODE OUTPUT'
    )
  )
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  expect(document.querySelectorAll('[data-project-terminal]')).toHaveLength(1)
})

it('blocks terminal during failed merge restoration and enables it after explicit recovery finds no candidate', async () => {
  const workspace = currentWorkspace()
  useCreationStore.setState({ workspace: { ...workspace, mergePending: true } })
  vi.mocked(commands.getCreationGitMerge)
    .mockResolvedValueOnce({
      status: 'error',
      error: { code: 'io', detail: 'Merge receipt unreadable' },
    })
    .mockResolvedValue({ status: 'ok', data: null })
  render(<CreationView />)
  expect(
    await screen.findByText(
      'Merge candidate unavailable. Reopen version history.'
    )
  ).toBeVisible()
  expect(
    nav().queryByRole('button', { name: 'Terminal' })
  ).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await userEvent.click(await screen.findByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
})

it('retains an opening terminal when a mode confirmation is armed and then cancelled', async () => {
  let complete!: (
    value: Awaited<ReturnType<typeof commands.openProjectTerminal>>
  ) => void
  vi.mocked(commands.openProjectTerminal).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve
      })
  )
  render(
    <>
      <CreationView />
      <CreationModeButton />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await waitFor(() => expect(complete).toBeDefined())
  await userEvent.click(
    screen.getByRole('button', { name: 'Return to performance mode' })
  )
  await screen.findByRole('button', {
    name: 'Click again to switch to Performance mode',
  })
  await act(async () =>
    complete({
      status: 'ok',
      data: {
        id: 'terminal-0',
        identity: 'terminal-project',
        state: 'running',
        exitCode: null,
      },
    })
  )
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(await screen.findByText('Shell running')).toBeVisible()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(screen.getByRole('textbox', { name: 'Terminal input' })).toHaveFocus()
})

it('ends the current terminal before replacing its project and opens the next only on request', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  const next = {
    ...currentWorkspace(),
    project: {
      ...currentWorkspace().project,
      identity: 'replacement-project',
      root: '/replacement',
    },
  }
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: next,
  })
  // Exercise the existing project-open flow, not a mocked workspace store.
  vi.mocked(confirm).mockResolvedValueOnce(true)
  await act(async () => {
    expect(
      await useCreationStore.getState().open('/replacement'),
      JSON.stringify(useCreationStore.getState().error)
    ).toBe(true)
  })
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
    'terminal-project',
    'terminal-1'
  )
  expect(await screen.findByText('Shell running')).toBeVisible()
  expect(commands.openProjectTerminal).toHaveBeenLastCalledWith(
    'replacement-project',
    expect.any(Number),
    expect.any(Number)
  )
})

it('keeps ending and failed-cleanup feedback when EOF and exit arrive late', async () => {
  let complete:
    | ((
        value: Awaited<ReturnType<typeof commands.closeProjectTerminal>>
      ) => void)
    | undefined
  vi.mocked(commands.closeProjectTerminal).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        complete = resolve
        pendingClose = resolve
      })
  )
  let exited = false,
    observedExit = false
  vi.mocked(commands.getProjectTerminal).mockImplementation(async () => {
    observedExit = exited
    return {
      status: 'ok',
      data: {
        identity: 'terminal-project',
        id: 'terminal-1',
        state: exited ? 'exited' : 'running',
        exitCode: exited ? 7 : null,
      },
    }
  })
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await endTerminalFromToolbar()
  await act(async () => {
    if (!deliver) throw new Error('No pending read')
    deliver({
      status: 'ok',
      data: {
        sessionId: 'terminal-1',
        sequence: ++sequence,
        bytes: [],
        eof: true,
        exitCode: null,
        error: null,
      },
    })
  })
  expect(screen.getByText('Ending terminal…')).toBeVisible()
  expect(screen.getByRole('button', { name: 'End terminal' })).toBeDisabled()
  await act(async () => {
    if (!complete) throw new Error('No pending close')
    complete({ status: 'error', error: 'A managed job could not be stopped' })
  })
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'A managed job could not be stopped'
  )
  exited = true
  await waitFor(() => expect(observedExit).toBe(true))
  expect(screen.getByRole('alert')).toHaveTextContent(
    'A managed job could not be stopped'
  )
  expect(screen.getByText('Terminal error')).toBeVisible()
  expect(screen.getByRole('button', { name: 'End terminal' })).toBeEnabled()
  expect(
    screen.queryByRole('button', { name: 'Open terminal' })
  ).not.toBeInTheDocument()
})

it('cleans an externally revoked session only after native absence is confirmed and lets the user reopen', async () => {
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await act(async () => {
    if (!deliver) throw new Error('No pending read')
    deliver({ status: 'error', error: 'The terminal session expired' })
  })
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The terminal session expired'
  )
  vi.mocked(commands.closeProjectTerminal).mockResolvedValueOnce({
    status: 'error',
    error: 'The terminal session expired',
  })
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: null,
  })
  await endTerminalFromToolbar()
  expect(await screen.findByText('Terminal ended')).toBeVisible()
  expect(
    screen.queryByRole('textbox', { name: 'Terminal input' })
  ).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(2)
})

it.each(['query-failure', 'same-owner', 'newer-owner'] as const)(
  'retains close failure without native absence proof (%s)',
  async condition => {
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    vi.mocked(commands.closeProjectTerminal).mockResolvedValueOnce({
      status: 'error',
      error: 'Cleanup not confirmed',
    })
    if (condition === 'query-failure')
      vi.mocked(commands.getProjectTerminal).mockRejectedValueOnce(
        new Error('Ownership query unavailable')
      )
    else
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          identity: 'terminal-project',
          id: condition === 'newer-owner' ? 'terminal-newer' : 'terminal-1',
          state: 'running',
          exitCode: null,
        },
      })
    await endTerminalFromToolbar()
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Cleanup not confirmed'
    )
    expect(
      screen.queryByRole('button', { name: 'Open terminal' })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('textbox', { name: 'Terminal input' })
    ).toBeInTheDocument()
    expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'terminal-1'
    )
    expect(commands.closeProjectTerminal).not.toHaveBeenCalledWith(
      'terminal-project',
      'terminal-newer'
    )
  }
)

it('does not restart an ended terminal on a page remount but a fresh explicit visit opens it', async () => {
  const page = render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await endTerminalFromToolbar()
  await screen.findByText('Terminal ended')
  await userEvent.click(
    nav().getByRole('button', { name: 'PNDS creation assistant' })
  )
  page.unmount()
  render(<CreationView />)
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
  expect(document.querySelector('[data-project-terminal]')).toBeNull()
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  expect(await screen.findByText('Shell running')).toBeVisible()
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(2)
})

it('confirms a terminal retained across reload before committing a project-menu switch', async () => {
  const original = currentWorkspace()
  const next = {
    ...original,
    project: {
      ...original.project,
      identity: 'replacement-project',
      root: '/replacement',
      name: 'Replacement',
    },
  }
  vi.mocked(commands.describeCreationProjects).mockResolvedValue({
    status: 'ok',
    data: [{ path: '/replacement', project: next.project, error: null }],
  })
  vi.mocked(commands.prepareCreationProject)
    .mockResolvedValueOnce({ status: 'ok', data: next })
    .mockResolvedValueOnce({ status: 'ok', data: next })
  vi.mocked(commands.getProjectTerminalQuitOwner).mockResolvedValue({
    status: 'ok',
    data: { identity: 'previous-project', sessionId: 'previous-terminal' },
  })
  vi.mocked(commands.closeProjectTerminal).mockImplementationOnce(
    () => new Promise(resolve => (pendingClose = resolve))
  )
  const chooseReplacement = async () => {
    await userEvent.click(
      screen.getByRole('button', { name: 'Switch to another project' })
    )
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Replacement' })
    )
  }
  expect(useCreationTerminalStore.getState().hasSession).toBe(false)
  render(<CreationView />)
  await chooseReplacement()
  await waitFor(() => expect(useCreationStore.getState().opening).toBe(false))
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('A previous terminal session'),
    expect.objectContaining({ okLabel: 'End and continue' })
  )
  expect(currentWorkspace().project).toEqual(original.project)
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()

  vi.mocked(confirm).mockResolvedValueOnce(true)
  await chooseReplacement()
  await waitFor(() =>
    expect(commands.closeProjectTerminal).toHaveBeenCalledExactlyOnceWith(
      'previous-project',
      'previous-terminal'
    )
  )
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
  await act(async () => pendingClose?.({ status: 'ok', data: null }))
  await waitFor(() => expect(currentWorkspace().project).toEqual(next.project))
  expect(commands.commitCreationProject).toHaveBeenCalledExactlyOnceWith(
    'replacement-project',
    expect.any(String)
  )
  expect(commands.openProjectTerminal).not.toHaveBeenCalled()
})

it('preserves the workspace when the retained terminal owner lookup fails', async () => {
  const original = currentWorkspace()
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: {
      ...original,
      project: {
        ...original.project,
        identity: 'replacement-project',
        root: '/replacement',
      },
    },
  })
  vi.mocked(commands.getProjectTerminalQuitOwner).mockResolvedValueOnce({
    status: 'error',
    error: 'Terminal ownership unavailable',
  })

  expect(await useCreationStore.getState().open('/replacement')).toBe(false)
  expect(currentWorkspace().project).toEqual(original.project)
  expect(useCreationStore.getState().error?.detail).toBe(
    'Terminal ownership unavailable'
  )
  expect(confirm).not.toHaveBeenCalled()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
})

it('can cancel entering a prepared workspace when the original terminal survived a reload', async () => {
  const target = currentWorkspace()
  useCreationStore.setState({ active: false, workspace: null })
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: target,
  })
  vi.mocked(commands.getProjectTerminalQuitOwner).mockResolvedValueOnce({
    status: 'ok',
    data: { identity: 'previous-project', sessionId: 'previous-terminal' },
  })

  await useCreationStore.getState().prepareModeSwitch(target.project.root)
  expect(useCreationStore.getState().modePhase).toBe('armed')
  expect(await useCreationStore.getState().commitModeSwitch()).toBe(false)
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('managed jobs'),
    expect.objectContaining({ okLabel: 'End and continue' })
  )
  expect(useCreationStore.getState()).toMatchObject({
    active: false,
    workspace: null,
    modePhase: 'idle',
  })
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
})

it('keeps the current terminal and author draft when a project-menu switch is cancelled', async () => {
  const original = currentWorkspace()
  const path = 'public/author.js'
  useCreationStore.setState({
    workspace: {
      ...original,
      files: [
        ...original.files,
        { path, category: 'pages', kind: 'text', size: 12 },
      ],
    },
  })
  const next = {
    ...original,
    project: {
      ...original.project,
      identity: 'replacement-project',
      root: '/replacement',
      name: 'Replacement',
    },
  }
  vi.mocked(commands.readCreationFile).mockResolvedValue({
    status: 'ok',
    data: { kind: 'text', text: 'original text', version: 'readme-v1' },
  })
  vi.mocked(commands.describeCreationProjects).mockResolvedValue({
    status: 'ok',
    data: [{ path: '/replacement', project: next.project, error: null }],
  })
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: next,
  })
  // Approve the existing ordinary-draft discard consequence, then cancel
  // ending this terminal. Neither choice may apply a write or stop yet.
  vi.mocked(confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  render(<CreationView />)
  await userEvent.click(screen.getByRole('treeitem', { name: path }))
  editText(await findEditorWithText('original text'), 'author draft')
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await output('OLD_PROJECT_MARKER')
  await userEvent.click(
    screen.getByRole('button', { name: 'Switch to another project' })
  )
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'Replacement' })
  )
  await waitFor(() => expect(useCreationStore.getState().opening).toBe(false))
  expect(useCreationStore.getState().workspace?.project.identity).toBe(
    'terminal-project'
  )
  expect(screen.getByText('Shell running')).toBeVisible()
  const input = screen.getByRole('textbox', { name: 'Terminal input' })
  fireEvent.keyDown(input, { key: 'x', code: 'KeyX' })
  await waitFor(() =>
    expect(commands.writeProjectTerminal).toHaveBeenLastCalledWith(
      'terminal-project',
      'terminal-1',
      [120]
    )
  )
  await userEvent.click(screen.getByRole('treeitem', { name: path }))
  expect(await findEditorWithText('author draft')).toBeVisible()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
  expect(commands.saveCreationFile).not.toHaveBeenCalled()
})

it('does not create a target directory when terminal consent is cancelled in the new-project form', async () => {
  const original = currentWorkspace()
  vi.mocked(open).mockResolvedValueOnce('/scores')
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await userEvent.click(
    screen.getByRole('button', { name: 'Switch to another project' })
  )
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'New project' })
  )
  const form = within(
    await screen.findByRole('dialog', { name: 'New project' })
  )
  await userEvent.type(
    form.getByRole('textbox', { name: 'Work name' }),
    'New Score'
  )
  await userEvent.click(
    form.getByRole('button', { name: 'Choose parent folder' })
  )
  await form.findByDisplayValue('/scores')
  await userEvent.click(form.getByRole('button', { name: 'Create locally' }))
  await waitFor(() =>
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('End this terminal'),
      expect.any(Object)
    )
  )
  await waitFor(() =>
    expect(form.getByRole('button', { name: 'Cancel' })).toBeEnabled()
  )
  expect(commands.createBlankProject).not.toHaveBeenCalled()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.stopProject).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
  expect(useCreationStore.getState().workspace).toBe(original)
  expect(useCreationTerminalStore.getState().phase).toBe('running')
  await userEvent.click(form.getByRole('button', { name: 'Cancel' }))
  expect(
    screen.getByRole('textbox', { name: 'Terminal input' })
  ).toBeInTheDocument()
})

it.each(['cancel', 'cleanup failure', 'runtime change during close'])(
  'keeps a pending Save choice unapplied after %s',
  async outcome => {
    const original = currentWorkspace()
    const next = {
      ...original,
      project: {
        ...original.project,
        identity: 'replacement-project',
        root: '/replacement',
        name: 'Replacement',
      },
    }
    vi.mocked(commands.describeCreationProjects).mockResolvedValue({
      status: 'ok',
      data: [{ path: '/replacement', project: next.project, error: null }],
    })
    vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
      status: 'ok',
      data: next,
    })
    vi.mocked(commands.saveCreationPendingDocument).mockImplementation(
      async (_identity, input) => ({
        status: 'ok',
        data: {
          id: input.id,
          name: input.name,
          version: 'saved-1',
          size: input.text.length,
          totalCharacters: input.text.length,
        },
      })
    )
    vi.mocked(message).mockReset().mockResolvedValue('Save and continue')
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    if (outcome === 'runtime change during close')
      vi.mocked(commands.closeProjectTerminal).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            pendingClose = resolve
          })
      )
    render(<CreationView />)
    await userEvent.click(screen.getByRole('button', { name: 'Add resource' }))
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'New text file' })
    )
    await userEvent.type(
      await screen.findByRole('textbox', { name: 'Document name' }),
      'Notes{Enter}'
    )
    editText(await findEditorWithText(''), 'private author draft')
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      screen.getByRole('button', { name: 'Switch to another project' })
    )
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'Replacement' })
    )
    if (outcome === 'runtime change during close') {
      await waitFor(() => expect(pendingClose).toBeDefined())
      if (initialRuntime.status !== 'ok') throw new Error('No runtime fixture')
      vi.mocked(commands.getCreationRuntime).mockResolvedValue({
        status: 'ok',
        data: { ...initialRuntime.data, generation: '1' },
      })
      await act(async () => {
        pendingClose?.({ status: 'ok', data: null })
        pendingClose = undefined
      })
      expect(commands.closeCreationProject).toHaveBeenCalledWith(
        'replacement-project'
      )
    }
    await waitFor(() => expect(useCreationStore.getState().opening).toBe(false))
    expect(commands.saveCreationPendingDocument).not.toHaveBeenCalled()
    expect(commands.commitCreationProject).not.toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
    expect(useCreationStore.getState().workspace?.project.identity).toBe(
      'terminal-project'
    )
    await userEvent.click(nav().getByRole('button', { name: /^Notes/ }))
    expect(await findEditorWithText('private author draft')).toBeVisible()
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
  }
)

it.each(['cancel', 'cleanup failure'])(
  'preserves the running workspace when returning to performance meets terminal %s',
  async outcome => {
    const workspace = currentWorkspace()
    const base = await commands.getCreationRuntime()
    if (base.status === 'error') throw new Error('No runtime fixture')
    vi.mocked(commands.getCreationRuntime).mockResolvedValue({
      status: 'ok',
      data: {
        ...base.data,
        projectRoot: workspace.project.root,
        snapshot: {
          ...base.data.snapshot,
          status: 'ready',
          projectPath: workspace.project.root,
          projectName: 'Score',
        },
      },
    })
    useSessionStore.setState({ sessionStatus: 'ready' })
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    render(
      <>
        <CreationView />
        <CreationModeButton />
      </>
    )
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      screen.getByRole('button', { name: 'Return to performance mode' })
    )
    await userEvent.click(
      await screen.findByRole('button', {
        name: 'Click again to switch to Performance mode',
      })
    )
    await waitFor(() =>
      expect(useCreationStore.getState().modePhase).toBe('idle')
    )
    expect(confirm).toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
    expect(commands.commitCreationProject).not.toHaveBeenCalled()
    expect(useCreationStore.getState().active).toBe(true)
    expect(useCreationStore.getState().workspace?.project.identity).toBe(
      'terminal-project'
    )
    expect(useSessionStore.getState().sessionStatus).toBe('ready')
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal input' }), {
      key: 'x',
      code: 'KeyX',
    })
    await waitFor(() =>
      expect(commands.writeProjectTerminal).toHaveBeenLastCalledWith(
        'terminal-project',
        'terminal-1',
        [120]
      )
    )
  }
)

function versionHistoryWithChanges() {
  vi.mocked(commands.getCreationGitStatus).mockResolvedValue({
    status: 'ok',
    data: {
      state: 'available',
      head: 'b',
      branch: 'main',
      detail: null,
      changes: [
        {
          path: 'README.md',
          staged: false,
          unstaged: true,
          untracked: false,
          indexStatus: ' ',
          diskStatus: 'M',
        },
      ],
    },
  })
  vi.mocked(commands.getCreationGitVersions).mockResolvedValue({
    status: 'ok',
    data: {
      head: 'b',
      branches: [{ name: 'main', tip: 'b' }],
      nextOffset: null,
      limited: false,
      versions: [
        {
          id: 'b',
          message: 'Current version',
          author: 'Creator',
          timestamp: 2,
          parents: ['a'],
          files: ['README.md'],
        },
        {
          id: 'a',
          message: 'Starting point',
          author: 'Creator',
          timestamp: 1,
          parents: [],
          files: ['README.md'],
        },
      ],
    },
  })
  vi.mocked(commands.getCreationGitComparison).mockResolvedValue({
    status: 'ok',
    data: {
      token: 'comparison',
      before: { commit: 'a', message: 'Before', saved: false },
      after: { commit: 'b', message: 'After', saved: true },
      files: [],
    },
  })
  vi.mocked(commands.getCreationGitTaskPending).mockResolvedValue({
    status: 'ok',
    data: true,
  })
  vi.mocked(commands.previewCreationGitSwitch).mockResolvedValue({
    status: 'ok',
    data: {
      token: 'reviewed-switch',
      commit: 'a',
      paths: ['README.md'],
      discardedPaths: ['README.md'],
    },
  })
  vi.mocked(commands.confirmCreationGitSwitch).mockResolvedValue({
    status: 'ok',
    data: null,
  })
}

it.each(['cancel', 'cleanup failure'])(
  'keeps the current task and saved version before terminal %s on a version switch',
  async outcome => {
    versionHistoryWithChanges()
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      nav().getByRole('button', { name: 'Version history' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: /Starting point/ })
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Switch to this version' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Discard changes and switch' })
    )
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    expect(commands.endCreationGitAssistantTask).not.toHaveBeenCalled()
    expect(commands.confirmCreationGitSwitch).not.toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    expect(
      screen.getByRole('textbox', { name: 'Terminal input' })
    ).toHaveFocus()
  }
)

it.each(['cancel', 'cleanup failure'])(
  'keeps task, drafts and runtime before terminal %s when preparing a merge candidate',
  async outcome => {
    versionHistoryWithChanges()
    vi.mocked(commands.probeCreationGitMerge).mockResolvedValue({
      status: 'ok',
      data: {
        relation: 'diverged',
        source: 'a',
        target: 'b',
        base: null,
        branch: 'main',
        dirty: true,
      },
    })
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      nav().getByRole('button', { name: 'Version history' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: /Starting point/ })
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Merge into current version' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Discard changes and merge' })
    )
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    expect(commands.endCreationGitAssistantTask).not.toHaveBeenCalled()
    expect(commands.confirmCreationGitVersion).not.toHaveBeenCalled()
    expect(commands.prepareCreationGitMerge).not.toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
  }
)

it('finishes the same quit request when the user ends its terminal while native approval waits', async () => {
  let finishApproval!: (
    value: Awaited<ReturnType<typeof commands.beginProjectTerminalQuit>>
  ) => void
  vi.mocked(commands.beginProjectTerminalQuit).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishApproval = resolve
      })
  )
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  let quitting!: Promise<void>
  act(() => {
    quitting = requestQuit()
  })
  await waitFor(() => expect(finishApproval).toBeDefined())
  await endTerminalFromToolbar()
  expect(await screen.findByText('Terminal ended')).toBeVisible()
  expect(commands.quitApp).not.toHaveBeenCalled()
  await act(async () => {
    finishApproval({ status: 'ok', data: 1 })
    await quitting
  })
  expect(commands.beginProjectTerminalQuit).toHaveBeenCalledTimes(1)
  expect(commands.quitApp).toHaveBeenCalledTimes(1)
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
})

it('offers Cancel before quitting with only a project terminal and no score session', async () => {
  vi.mocked(commands.quitApp).mockResolvedValue({ status: 'ok', data: null })
  render(
    <>
      <CreationView />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await act(async () => requestQuit())
  expect(screen.getByRole('alertdialog')).toBeVisible()
  expect(commands.quitApp).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.getByText('Shell running')).toBeVisible()
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
})

async function nativeTerminalQuit(
  identity: string,
  sessionId: string,
  token = 1
) {
  const callback = vi
    .mocked(listen)
    .mock.calls.slice()
    .reverse()
    .find(([name]) => name === 'terminal-quit-requested-event')?.[1]
  expect(callback).toBeDefined()
  await act(async () =>
    callback?.({
      event: 'terminal-quit-requested-event',
      id: 1,
      payload: { identity, sessionId, token },
    })
  )
}

it('routes repeated native quit requests to one cancellable confirmation and rejects an old owner', async () => {
  vi.mocked(commands.getProjectTerminalQuitOwner).mockImplementation(
    async () => ({
      status: 'ok',
      data: {
        sessionId: `terminal-${session}`,
        identity: 'terminal-project',
      },
    })
  )
  render(
    <>
      <AppShell />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await nativeTerminalQuit('terminal-project', 'terminal-1')
  await nativeTerminalQuit('terminal-project', 'terminal-1')
  expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
  await nativeTerminalQuit('old-project', 'old-session', 71)
  expect(commands.finishProjectTerminalQuit).toHaveBeenCalledWith(71)
  expect(commands.finishProjectTerminalQuit).not.toHaveBeenCalledWith(1)
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  await endTerminalFromToolbar()
  await screen.findByText('Terminal ended')
  await userEvent.click(screen.getByRole('button', { name: 'Open terminal' }))
  await screen.findByText('Shell running')
  const closes = vi.mocked(commands.closeProjectTerminal).mock.calls.length
  await nativeTerminalQuit('terminal-project', 'terminal-1')
  await nativeTerminalQuit('old-project', 'terminal-2')
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  expect(commands.closeProjectTerminal).toHaveBeenCalledTimes(closes)
  expect(commands.quitApp).not.toHaveBeenCalled()
})

it.each(['menu', 'Dock'])(
  'confirms %s quit after the main document reloads with a retained native terminal',
  async source => {
    useCreationStore.setState({ active: false, workspace: null })
    vi.mocked(commands.getProjectTerminalQuitOwner).mockResolvedValue({
      status: 'ok',
      data: { identity: 'old-project', sessionId: 'old-session' },
    })
    vi.mocked(commands.quitApp).mockResolvedValue({ status: 'ok', data: null })
    render(
      <>
        <AppShell />
        <QuitConfirmDialog />
      </>
    )
    const request = () =>
      source === 'menu'
        ? act(async () => requestQuit())
        : nativeTerminalQuit('old-project', 'old-session')
    if (source === 'Dock') {
      await nativeTerminalQuit('different-project', 'old-session', 71)
      expect(commands.finishProjectTerminalQuit).toHaveBeenCalledWith(71)
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    }
    await request()
    expect(screen.getByRole('alertdialog')).toBeVisible()
    expect(commands.quitApp).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
    await request()
    await userEvent.click(screen.getByRole('button', { name: 'End & Quit' }))
    await waitFor(() => expect(commands.quitApp).toHaveBeenCalledOnce())
    expect(commands.closeProjectTerminal).toHaveBeenCalledExactlyOnceWith(
      'old-project',
      'old-session'
    )
    expect(commands.getProjectTerminal).not.toHaveBeenCalled()
  }
)

it('ignores a late owner reply after the main window has opened and ended another terminal', async () => {
  type Owner = Awaited<ReturnType<typeof commands.getProjectTerminalQuitOwner>>
  let finish!: (owner: Owner) => void
  vi.mocked(commands.getProjectTerminalQuitOwner).mockImplementationOnce(
    () => new Promise(resolve => (finish = resolve))
  )
  render(
    <>
      <CreationView />
      <QuitConfirmDialog />
    </>
  )
  let quitting!: Promise<void>
  act(() => {
    quitting = requestQuit()
  })
  await waitFor(() => expect(finish).toBeDefined())
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await endTerminalFromToolbar()
  await screen.findByText('Terminal ended')

  await act(async () => {
    finish({
      status: 'ok',
      data: { identity: 'previous-project', sessionId: 'previous-terminal' },
    })
    await quitting
  })
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  expect(useCreationTerminalStore.getState().hasSession).toBe(false)
  expect(commands.closeProjectTerminal).toHaveBeenCalledExactlyOnceWith(
    'terminal-project',
    'terminal-1'
  )
  expect(commands.quitApp).not.toHaveBeenCalled()
})

it('retains the native quit barrier while duplicate Dock events await the same owner lookup', async () => {
  useCreationStore.setState({ active: false, workspace: null })
  type Owner = Awaited<ReturnType<typeof commands.getProjectTerminalQuitOwner>>
  let finish!: (owner: Owner) => void
  vi.mocked(commands.getProjectTerminalQuitOwner).mockImplementationOnce(
    () => new Promise(resolve => (finish = resolve))
  )
  render(
    <>
      <AppShell />
      <QuitConfirmDialog />
    </>
  )
  await nativeTerminalQuit('old-project', 'old-session')
  await nativeTerminalQuit('old-project', 'old-session')
  expect(commands.getProjectTerminalQuitOwner).toHaveBeenCalledOnce()
  expect(commands.finishProjectTerminalQuit).not.toHaveBeenCalledWith(1)
  await act(async () =>
    finish({
      status: 'ok',
      data: { identity: 'old-project', sessionId: 'old-session' },
    })
  )
  expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(commands.finishProjectTerminalQuit).toHaveBeenCalledExactlyOnceWith(1)
})

it('requires confirmation when a native owner appears at the final exit check', async () => {
  useCreationStore.setState({ active: false, workspace: null })
  vi.mocked(commands.getProjectTerminalQuitOwner)
    .mockResolvedValueOnce({ status: 'ok', data: null })
    .mockResolvedValueOnce({
      status: 'ok',
      data: { identity: 'old-project', sessionId: 'late-owner' },
    })
  vi.mocked(commands.quitApp)
    .mockResolvedValueOnce({
      status: 'error',
      error: 'creation.terminal.confirmQuitOwner',
    })
    .mockResolvedValueOnce({ status: 'ok', data: null })
  render(<QuitConfirmDialog />)
  await act(async () => requestQuit())
  expect(screen.getByRole('alertdialog')).toBeVisible()
  expect(commands.getProjectTerminalQuitOwner).toHaveBeenCalledTimes(2)
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'End & Quit' }))
  await waitFor(() => expect(commands.quitApp).toHaveBeenCalledTimes(2))
  expect(commands.closeProjectTerminal).toHaveBeenCalledExactlyOnceWith(
    'old-project',
    'late-owner'
  )
})

it('confirms a native quit while opening and waits for the actual session before ending and quitting', async () => {
  let finish!: (
    value: Awaited<ReturnType<typeof commands.openProjectTerminal>>
  ) => void
  vi.mocked(commands.openProjectTerminal).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = value => {
          pendingOpen = undefined
          resolve(value)
        }
        pendingOpen = finish
      })
  )
  vi.mocked(commands.getProjectTerminalQuitOwner).mockResolvedValue({
    status: 'ok',
    data: {
      sessionId: 'opening-native',
      identity: 'terminal-project',
    },
  })
  vi.mocked(commands.quitApp).mockResolvedValue({ status: 'ok', data: null })
  render(
    <>
      <AppShell />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await waitFor(() => expect(finish).toBeDefined())
  await nativeTerminalQuit('terminal-project', 'opening-native')
  await userEvent.click(screen.getByRole('button', { name: 'End & Quit' }))
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.quitApp).not.toHaveBeenCalled()
  await act(async () =>
    finish({
      status: 'ok',
      data: {
        id: 'opening-native',
        identity: 'terminal-project',
        state: 'running',
        exitCode: null,
      },
    })
  )
  await waitFor(() =>
    expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'opening-native'
    )
  )
  await waitFor(() => expect(commands.quitApp).toHaveBeenCalledOnce())
})

it.each(['cancel', 'cleanup failure'])(
  'preserves the terminal before %s in the advanced saved-file restore',
  async outcome => {
    vi.mocked(commands.previewCreationGitRestore).mockResolvedValue({
      status: 'ok',
      data: { token: 'legacy-reviewed', commit: 'older', paths: ['README.md'] },
    })
    vi.mocked(commands.confirmCreationGitRestore).mockResolvedValue({
      status: 'ok',
      data: null,
    })
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    render(
      <>
        <CreationView />
        <CreationGitRestore
          identity="terminal-project"
          commit="older"
          onRestored={vi.fn()}
        />
      </>
    )
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      screen.getByRole('button', { name: 'Return to this version' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Restore saved files' })
    )
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    expect(commands.confirmCreationGitRestore).not.toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
  }
)

it.each(['cancel', 'cleanup failure'])(
  'preserves the terminal before %s of a confirmed GitHub fast-forward',
  async outcome => {
    versionHistoryWithChanges()
    vi.mocked(commands.getCreationGitStatus).mockResolvedValue({
      status: 'ok',
      data: {
        state: 'available',
        head: 'b',
        branch: 'main',
        changes: [],
        detail: null,
      },
    })
    vi.mocked(commands.getCreationGitTaskPending).mockResolvedValue({
      status: 'ok',
      data: false,
    })
    const account = { id: '7', login: 'composer', avatarUrl: '' }
    const auth = { configured: true, account, installationUrl: null }
    useGithubAuthStore.setState({ status: auth, error: null })
    vi.mocked(commands.githubAuthStatus).mockResolvedValue({
      status: 'ok',
      data: auth,
    })
    const status = {
      supported: true,
      templateBackupEligible: false,
      templateBackupPending: null,
      templateBackupPublished: false,
      templateBackupRecovered: false,
      branch: 'main',
      head: 'b',
      origin: null,
      repository: {
        id: '42',
        fullName: 'composer/score',
        private: false,
        canPush: true,
        defaultBranch: 'main',
      },
      accountId: '7',
      autoBackup: false,
      autoBackupPaused: false,
      firstBackupConfirmed: true,
      pending: false,
      relation: 'behind' as const,
      remoteHead: 'remote-next',
      stale: false,
      issue: null,
    }
    vi.mocked(commands.githubSyncStatus).mockResolvedValue({
      status: 'ok',
      data: status,
    })
    vi.mocked(commands.githubUpdate).mockResolvedValue({
      status: 'ok',
      data: {
        status: { ...status, head: 'remote-next', relation: 'equal' },
        paths: [],
      },
    })
    vi.mocked(confirm)
      .mockReset()
      .mockResolvedValue(outcome !== 'cancel')
    if (outcome === 'cleanup failure') {
      vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
        status: 'error',
        error: 'Managed jobs still owned',
      })
      vi.mocked(commands.getProjectTerminal).mockResolvedValue({
        status: 'ok',
        data: {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        },
      })
    }
    render(<CreationView />)
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      nav().getByRole('button', { name: 'Version history' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Manage GitHub repository' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Update from GitHub' })
    )
    await userEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: 'Update from GitHub',
      })
    )
    await waitFor(() => expect(confirm).toHaveBeenCalled())
    expect(commands.githubUpdate).not.toHaveBeenCalled()
    expect(commands.saveCreationFile).not.toHaveBeenCalled()
    expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
  }
)

it('keeps terminal quit authorization while a draft save waits through a repeated native quit', async () => {
  const original = currentWorkspace()
  const path = 'public/quit.js'
  useCreationStore.setState({
    workspace: {
      ...original,
      files: [
        ...original.files,
        { path, category: 'pages', kind: 'text', size: 12 },
      ],
    },
  })
  vi.mocked(commands.readCreationFile).mockResolvedValue({
    status: 'ok',
    data: { kind: 'text', text: 'original', version: 'before' },
  })
  let finishSave!: (
    value: Awaited<ReturnType<typeof commands.saveCreationFile>>
  ) => void
  vi.mocked(commands.saveCreationFile).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishSave = value => {
          pendingFileSave = undefined
          resolve(value)
        }
        pendingFileSave = finishSave
      })
  )
  let owned = true
  vi.mocked(commands.getProjectTerminal).mockImplementation(async () => ({
    status: 'ok',
    data: owned
      ? {
          id: 'terminal-1',
          identity: 'terminal-project',
          state: 'running',
          exitCode: null,
        }
      : null,
  }))
  vi.mocked(commands.closeProjectTerminal).mockImplementation(async () => {
    owned = false
    return { status: 'ok', data: null }
  })
  vi.mocked(commands.getProjectTerminalQuitOwner).mockImplementation(
    async () => ({
      status: 'ok',
      data: owned
        ? { identity: 'terminal-project', sessionId: 'terminal-1' }
        : null,
    })
  )
  vi.mocked(commands.beginProjectTerminalQuit).mockResolvedValue({
    status: 'ok',
    data: 41,
  })
  vi.mocked(commands.quitApp).mockResolvedValue({ status: 'ok', data: null })
  render(
    <>
      <AppShell />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(screen.getByRole('treeitem', { name: path }))
  editText(await findEditorWithText('original'), 'author waiting to save')
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await nativeTerminalQuit('terminal-project', 'terminal-1')
  await userEvent.click(screen.getByRole('button', { name: 'Save & Quit' }))
  await waitFor(() => expect(finishSave).toBeDefined())
  expect(commands.beginProjectTerminalQuit).toHaveBeenCalledOnce()
  expect(
    vi.mocked(commands.beginProjectTerminalQuit).mock.invocationCallOrder[0]
  ).toBeLessThan(
    vi.mocked(commands.closeProjectTerminal).mock.invocationCallOrder[0] ?? 0
  )
  await nativeTerminalQuit('terminal-project', 'terminal-1', 41)
  expect(commands.quitApp).not.toHaveBeenCalled()
  expect(commands.finishProjectTerminalQuit).not.toHaveBeenCalledWith(41)
  await act(async () => finishSave({ status: 'ok', data: 'after' }))
  await waitFor(() => expect(commands.quitApp).toHaveBeenCalledOnce())
  await waitFor(() =>
    expect(commands.finishProjectTerminalQuit).toHaveBeenCalledWith(41)
  )
})

it('does not let an older quit cancellation release a newer terminal quit intent', async () => {
  let finishOld!: (
    value: Awaited<ReturnType<typeof commands.finishProjectTerminalQuit>>
  ) => void
  vi.mocked(commands.beginProjectTerminalQuit)
    .mockReset()
    .mockResolvedValueOnce({ status: 'ok', data: 51 })
    .mockResolvedValueOnce({ status: 'ok', data: 52 })
  vi.mocked(commands.finishProjectTerminalQuit)
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishOld = resolve
        })
    )
    .mockResolvedValue({ status: 'ok', data: null })
  vi.mocked(commands.quitApp).mockResolvedValue({ status: 'ok', data: null })
  render(
    <>
      <CreationView />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await act(async () => requestQuit())
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(finishOld).toBeDefined())
  await act(async () => requestQuit())
  await act(async () => finishOld({ status: 'ok', data: null }))
  expect(screen.getByRole('alertdialog')).toBeVisible()
  expect(commands.finishProjectTerminalQuit).toHaveBeenCalledExactlyOnceWith(51)
  await act(async () => requestQuit())
  expect(commands.beginProjectTerminalQuit).toHaveBeenCalledTimes(2)
  await userEvent.click(screen.getByRole('button', { name: 'End & Quit' }))
  await waitFor(() => expect(commands.quitApp).toHaveBeenCalledOnce())
  await waitFor(() =>
    expect(commands.finishProjectTerminalQuit).toHaveBeenLastCalledWith(52)
  )
})

it.each(['success', 'failure'])(
  'blocks a fresh terminal through version replacement until %s after the old session ended',
  async outcome => {
    await offerTerminalPlan()
    versionHistoryWithChanges()
    let finishConsent!: (value: boolean) => void
    let finishSwitch!: (
      value: Awaited<ReturnType<typeof commands.confirmCreationGitSwitch>>
    ) => void
    vi.mocked(commands.confirmCreationGitSwitch).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishSwitch = resolve
        })
    )
    let owned = true
    vi.mocked(commands.getProjectTerminal).mockImplementation(async () => ({
      status: 'ok',
      data: owned
        ? {
            id: 'terminal-1',
            identity: 'terminal-project',
            state: 'running',
            exitCode: null,
          }
        : null,
    }))
    vi.mocked(commands.closeProjectTerminal).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          pendingClose = resolve
        })
    )
    vi.mocked(confirm)
      .mockReset()
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishConsent = resolve
          })
      )
    render(
      <>
        <AppShell />
        <QuitConfirmDialog />
      </>
    )
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    await screen.findByText('Shell running')
    await userEvent.click(
      nav().getByRole('button', { name: 'Version history' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: /Starting point/ })
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Switch to this version' })
    )
    await userEvent.click(
      await screen.findByRole('button', { name: 'Discard changes and switch' })
    )
    await waitFor(() => expect(finishConsent).toBeDefined())
    expect(useCreationTerminalStore.getState().phase).toBe('running')
    await act(async () => {
      await useAssistantStore.getState().handoffToTerminal('terminal-plan')
    })
    expect(commands.getProjectTerminalTaskContext).not.toHaveBeenCalled()
    expect(commands.writeProjectTerminalTask).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    expect(commands.writeProjectTerminal).not.toHaveBeenCalled()
    await act(async () => finishConsent(true))
    await waitFor(() => expect(pendingClose).toBeDefined())
    await nativeTerminalQuit('terminal-project', 'terminal-1', 81)
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(commands.beginProjectTerminalQuit).not.toHaveBeenCalled()
    expect(commands.finishProjectTerminalQuit).toHaveBeenCalledWith(81)
    await act(async () => {
      owned = false
      pendingClose?.({ status: 'ok', data: null })
      pendingClose = undefined
    })
    await waitFor(() => expect(finishSwitch).toBeDefined())
    expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
      'terminal-project',
      'terminal-1'
    )
    expect(showCreationTerminal('terminal-project')).toBe(false)
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
    await act(async () =>
      finishSwitch(
        outcome === 'success'
          ? { status: 'ok', data: null }
          : {
              status: 'error',
              error: { code: 'io', detail: 'Checkout failed' },
            }
      )
    )
    if (outcome === 'failure')
      expect(await screen.findByText('Checkout failed')).toBeVisible()
    await waitFor(() =>
      expect(nav().getByRole('button', { name: 'Terminal' })).toBeEnabled()
    )
    await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
    expect(await screen.findByText('Shell running')).toBeVisible()
    expect(commands.openProjectTerminal).toHaveBeenCalledTimes(2)
    expect(commands.openProjectTerminal).toHaveBeenLastCalledWith(
      'terminal-project',
      expect.any(Number),
      expect.any(Number)
    )
  }
)

it('keeps author drafts and the quit dialog after terminal cleanup fails before saving', async () => {
  const original = currentWorkspace()
  const path = 'public/failure.js'
  useCreationStore.setState({
    workspace: {
      ...original,
      files: [
        ...original.files,
        { path, category: 'pages', kind: 'text', size: 12 },
      ],
    },
  })
  vi.mocked(commands.readCreationFile).mockResolvedValue({
    status: 'ok',
    data: { kind: 'text', text: 'original', version: 'before' },
  })
  vi.mocked(commands.closeProjectTerminal).mockResolvedValue({
    status: 'error',
    error: 'Managed jobs still owned',
  })
  vi.mocked(commands.getProjectTerminal).mockResolvedValue({
    status: 'ok',
    data: {
      id: 'terminal-1',
      identity: 'terminal-project',
      state: 'running',
      exitCode: null,
    },
  })
  render(
    <>
      <CreationView />
      <QuitConfirmDialog />
    </>
  )
  await userEvent.click(screen.getByRole('treeitem', { name: path }))
  editText(await findEditorWithText('original'), 'author draft before quit')
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await screen.findByText('Shell running')
  await act(async () => requestQuit())
  await userEvent.click(screen.getByRole('button', { name: 'Save & Quit' }))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Managed jobs still owned'
  )
  expect(commands.saveCreationFile).not.toHaveBeenCalled()
  expect(commands.stopProjectGeneration).not.toHaveBeenCalled()
  expect(commands.quitApp).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  await userEvent.click(screen.getByRole('treeitem', { name: path }))
  expect(await findEditorWithText('author draft before quit')).toBeVisible()
})

it('waits for a pending terminal open and confirmed end before replacing a project', async () => {
  const original = currentWorkspace()
  const next = {
    ...original,
    project: {
      ...original.project,
      identity: 'replacement-project',
      root: '/replacement',
      name: 'Replacement',
    },
  }
  let finishOpen!: (
    value: Awaited<ReturnType<typeof commands.openProjectTerminal>>
  ) => void
  vi.mocked(commands.openProjectTerminal).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finishOpen = value => {
          pendingOpen = undefined
          resolve(value)
        }
        pendingOpen = finishOpen
      })
  )
  vi.mocked(commands.describeCreationProjects).mockResolvedValue({
    status: 'ok',
    data: [{ path: '/replacement', project: next.project, error: null }],
  })
  vi.mocked(commands.prepareCreationProject).mockResolvedValueOnce({
    status: 'ok',
    data: next,
  })
  vi.mocked(confirm).mockReset().mockResolvedValue(true)
  render(<CreationView />)
  await userEvent.click(nav().getByRole('button', { name: 'Terminal' }))
  await waitFor(() => expect(finishOpen).toBeDefined())
  await userEvent.click(
    screen.getByRole('button', { name: 'Switch to another project' })
  )
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'Replacement' })
  )
  await waitFor(() => expect(confirm).toHaveBeenCalled())
  expect(commands.closeProjectTerminal).not.toHaveBeenCalled()
  expect(commands.commitCreationProject).not.toHaveBeenCalled()
  expect(useCreationStore.getState().workspace?.project.identity).toBe(
    'terminal-project'
  )
  await act(async () =>
    finishOpen({
      status: 'ok',
      data: {
        id: 'delayed-native',
        identity: 'terminal-project',
        state: 'running',
        exitCode: null,
      },
    })
  )
  await waitFor(() =>
    expect(useCreationStore.getState().workspace?.project.identity).toBe(
      'replacement-project'
    )
  )
  expect(commands.closeProjectTerminal).toHaveBeenCalledWith(
    'terminal-project',
    'delayed-native'
  )
  expect(
    vi.mocked(commands.closeProjectTerminal).mock.invocationCallOrder[0]
  ).toBeLessThan(
    vi.mocked(commands.commitCreationProject).mock.invocationCallOrder[0] ?? 0
  )
  expect(commands.openProjectTerminal).toHaveBeenCalledTimes(1)
})
