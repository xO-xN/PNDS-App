import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { projectTerminalPaths } from './project-terminal-paths'

const parse = (shell: string, words: string) =>
  execFileSync(shell, ['-c', `set -- ${words}; printf '%s\\0' "$@"`], {
    encoding: 'utf8',
  })
    .slice(0, -1)
    .split('\0')

describe('terminal file paths', () => {
  it('preserves absolute paths, spaces, Unicode and shell syntax as separate literal arguments', () => {
    const paths = [
      '/工程 with space/score.js',
      "/Finder/it's a file.js",
      '/Finder/$(printf injected); `printf injected` & * ? [a] {b} ! #.txt',
      '/Finder/"quoted" \\backslash é 👩🏽‍💻.txt',
      '/Finder/a directory/',
    ]
    const words = projectTerminalPaths(paths)
    expect(parse('/bin/sh', words)).toEqual(paths)
    expect(words.endsWith(' ')).toBe(true)
  })

  it.each(
    process.platform === 'darwin' ? ['/bin/zsh', '/bin/bash'] : ['/bin/bash']
  )(
    'preserves control characters in %s without sending terminal controls',
    shell => {
      const paths = [
        "/工程/line\nreturn\rtab\tquote' slash\\.txt",
        '/Finder/\x1b[201~\x03\x04\x7f.txt',
      ]
      const words = projectTerminalPaths(paths)
      expect(
        Array.from(words).every(character => {
          const code = character.charCodeAt(0)
          return code >= 32 && code !== 127
        })
      ).toBe(true)
      expect(parse(shell, words)).toEqual(paths)
    }
  )

  it.each(
    [
      [],
      [''],
      ['relative.txt'],
      ['/valid', 'relative.txt'],
      ['/bad\0file'],
    ].map(paths => ({ paths }))
  )('refuses an invalid drop $paths as a whole', ({ paths }) => {
    expect(projectTerminalPaths(paths)).toBe('')
  })
})
