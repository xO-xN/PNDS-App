import type { ITheme } from 'ghostty-web'

/** Read the current Host palette from the root theme tokens. */
export function projectTerminalTheme(
  style = getComputedStyle(document.documentElement)
): Required<ITheme> {
  const slots = [
    'foreground',
    'background',
    'cursor',
    'cursorAccent',
    'selectionBackground',
    'selectionForeground',
    'black',
    'red',
    'green',
    'yellow',
    'blue',
    'magenta',
    'cyan',
    'white',
    'brightBlack',
    'brightRed',
    'brightGreen',
    'brightYellow',
    'brightBlue',
    'brightMagenta',
    'brightCyan',
    'brightWhite',
  ] as const
  return Object.fromEntries(
    slots.map(slot => [
      slot,
      style
        .getPropertyValue(
          `--pnds-terminal-${slot.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`
        )
        .trim(),
    ])
  ) as Required<ITheme>
}
