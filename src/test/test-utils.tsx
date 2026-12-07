import React, { useState } from 'react'
import {
  fireEvent,
  render,
  screen,
  type RenderOptions,
} from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import i18n from '@/i18n/config'
import userEvent from '@testing-library/user-event'
import { useProjectStore } from '@/store/project-store'
import {
  ThemeProviderContext,
  type Theme,
  type ThemeProviderState,
} from '@/lib/theme-context'

interface AllTheProvidersProps {
  children: React.ReactNode
}

/**
 * Mock ThemeProvider for tests that doesn't depend on Tauri or localStorage
 */
function MockThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>('light')

  const value: ThemeProviderState = {
    theme,
    setTheme,
  }

  return (
    <ThemeProviderContext.Provider value={value}>
      {children}
    </ThemeProviderContext.Provider>
  )
}

const AllTheProviders = ({ children }: AllTheProvidersProps) => (
  <I18nextProvider i18n={i18n}>
    <MockThemeProvider>{children}</MockThemeProvider>
  </I18nextProvider>
)

const customRender = (
  ui: React.ReactElement,
  options?: Omit<RenderOptions, 'wrapper'>
) => render(ui, { wrapper: AllTheProviders, ...options })

/**
 * Pin an element's bounding rect. jsdom performs no layout, so tests that
 * derive geometry from rects (e.g. the sidebar drag) must state the boxes
 * they mean.
 */
export function mockBoundingClientRect(
  element: Element,
  rect: { top: number; left?: number; height?: number; width?: number }
): void {
  const { top, left = 20, height = 57, width = 280 } = rect
  element.getBoundingClientRect = () =>
    ({
      top,
      height,
      bottom: top + height,
      left,
      right: left + width,
      width,
      x: left,
      y: top,
      toJSON: () => ({}),
    }) as DOMRect
}

/**
 * Pin an element's layout offsets (offsetLeft/offsetWidth for the x axis,
 * offsetTop/offsetHeight for the y one). The indicator pills measure these
 * directly — unlike rects, the test DOM never recomputes them, so tests
 * state the boxes they mean. Pass the pair the axis under test reads.
 */
export function mockOffsets(
  element: Element,
  offsets: {
    left?: number
    width?: number
    top?: number
    height?: number
  }
): void {
  const { left, width, top, height } = offsets
  if (left !== undefined) {
    Object.defineProperty(element, 'offsetLeft', {
      configurable: true,
      get: () => left,
    })
  }
  if (width !== undefined) {
    Object.defineProperty(element, 'offsetWidth', {
      configurable: true,
      get: () => width,
    })
  }
  if (top !== undefined) {
    Object.defineProperty(element, 'offsetTop', {
      configurable: true,
      get: () => top,
    })
  }
  if (height !== undefined) {
    Object.defineProperty(element, 'offsetHeight', {
      configurable: true,
      get: () => height,
    })
  }
}

/**
 * Right-clicks the folder switch and waits for its Radix context menu to
 * portal in (v1.2.2, issue #28). Returns the menu content element.
 */
export async function openFolderContextMenu(
  target: HTMLElement
): Promise<HTMLElement> {
  fireEvent.contextMenu(target)
  return await screen.findByTestId('folder-context-menu')
}

/** Creates a fixture folder through the same unique-name action as the UI. */
export function createFolderOrFail(name: string): string {
  return useProjectStore.getState().createFolder(name)
}

export * from '@testing-library/react'
export { customRender as render }

/** Exercise the App select's popup instead of dispatching a native change event. */
export async function chooseSelectOption(
  label: string,
  option: string
): Promise<void> {
  await userEvent.click(screen.getByRole('combobox', { name: label }))
  await userEvent.click(await screen.findByRole('option', { name: option }))
}

/** Open the inline browser before interacting with one of its named tabs. */
export function openFolderPicker() {
  const trigger = document.querySelector('[data-folder-browser-trigger]')
  if (trigger) fireEvent.keyDown(trigger, { key: 'ArrowRight' })
}
export function folderTab(name: string) {
  openFolderPicker()
  return screen.getByRole('tab', { name })
}
export async function selectFolderInPicker(name: string): Promise<void> {
  await userEvent.click(folderTab(name))
}
