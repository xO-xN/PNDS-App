import { create } from 'zustand'

interface KeyboardState {
  /**
   * v1.1.2: whether the Command (⌘) key is currently held (spec issue #4).
   * Drives the running-state sidebar peek. Reset on window blur so a Cmd+Tab away never leaves
   * the app stuck in peek mode.
   */
  commandKeyPressed: boolean
  setCommandKeyPressed: (pressed: boolean) => void
  /** Native selection can reveal without a main-frame Meta keydown. */
  projectSelectionRevealed: boolean
  setProjectSelectionRevealed: (revealed: boolean) => void
}

export const useKeyboardStore = create<KeyboardState>()(set => ({
  projectSelectionRevealed: false,
  setProjectSelectionRevealed: revealed =>
    set({ projectSelectionRevealed: revealed }),
  commandKeyPressed: false,
  setCommandKeyPressed: pressed => set({ commandKeyPressed: pressed }),
}))

// Count releases even when a native shortcut is still awaiting its focus check.
// Keep the count outside the reactive store so idle mouse moves publish nothing.
let commandReleaseRevision = 0

export function getCommandReleaseRevision(): number {
  return commandReleaseRevision
}

export function releaseCommandKey(): void {
  commandReleaseRevision += 1
  const { commandKeyPressed, projectSelectionRevealed } =
    useKeyboardStore.getState()
  if (commandKeyPressed || projectSelectionRevealed)
    useKeyboardStore.setState({
      commandKeyPressed: false,
      projectSelectionRevealed: false,
    })
}
