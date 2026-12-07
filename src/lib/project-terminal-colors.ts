interface RGB {
  r: number
  g: number
  b: number
}
interface Colors {
  foreground: RGB
  background: RGB
}

/** The pinned VT answers DSR but needs this bounded OSC 10/11 query bridge. */
export function createProjectTerminalColorResponder(
  colors: () => Colors | null,
  reply: (response: string) => void
) {
  return (command: 10 | 11, payload: string) => {
    const fields = payload.split(';')
    for (let index = 0; command + index <= 11; index++) {
      if (fields[index] !== '?') continue
      const code = command + index
      const current = colors()
      const color = code === 10 ? current?.foreground : current?.background
      if (!color) continue
      const rgb = [color.r, color.g, color.b]
        .map(channel => channel.toString(16).padStart(2, '0').repeat(2))
        .join('/')
      reply(`\x1b]${code};rgb:${rgb}\x1b\\`)
    }
  }
}
