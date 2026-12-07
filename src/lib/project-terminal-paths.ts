/** Shell words for native file drops, never raw terminal control characters. */
export function projectTerminalPaths(paths: readonly string[]): string {
  if (
    !paths.length ||
    paths.some(path => !path.startsWith('/') || path.includes('\0'))
  )
    return ''
  return `${paths.map(quotePath).join(' ')} `
}

function quotePath(path: string): string {
  const characters = Array.from(path)
  const isControl = (character: string) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127
  }
  if (!characters.some(isControl)) return `'${path.replaceAll("'", "'\\''")}'`
  // Bash/zsh ANSI-C quoting preserves unusual filenames without sending Enter,
  // Tab, Escape or bracketed-paste delimiters to the foreground application.
  const escaped = characters
    .map(character => {
      if (isControl(character))
        return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`
      if (character === '\\' || character === "'") return `\\${character}`
      return character
    })
    .join('')
  return `$'${escaped}'`
}
