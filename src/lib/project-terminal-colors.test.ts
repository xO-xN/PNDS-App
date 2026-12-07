import { describe, expect, it, vi } from 'vitest'
import { createProjectTerminalColorResponder } from './project-terminal-colors'
import { createProjectTerminalOscReader } from './project-terminal-osc'

const palette = {
  foreground: { r: 37, g: 43, b: 48 },
  background: { r: 243, g: 246, b: 248 },
}
const background = '\x1b]11;rgb:f3f3/f6f6/f8f8\x1b\\'
const foreground = '\x1b]10;rgb:2525/2b2b/3030\x1b\\'
const bytes = (value: string) => new TextEncoder().encode(value)

function colorStream(
  ...args: Parameters<typeof createProjectTerminalColorResponder>
) {
  const read = createProjectTerminalOscReader()
  const respond = createProjectTerminalColorResponder(...args)
  return (chunk: Uint8Array) =>
    read(chunk, (command, payload) => {
      if (command === 10 || command === 11) respond(command, payload)
    })
}

describe('terminal color query replies', () => {
  it.each(['\x07', '\x1b\\'])(
    'handles both OSC terminators and every split boundary: %j',
    ending => {
      const query = bytes(`中文\x1b]10;?${ending}\x1b]11;?${ending}`)
      for (let index = 0; index <= query.length; index++) {
        const reply = vi.fn()
        const consume = colorStream(() => palette, reply)
        consume(query.subarray(0, index))
        consume(query.subarray(index))
        expect(reply.mock.calls.map(([value]) => value)).toEqual([
          foreground,
          background,
        ])
      }
    }
  )
  it('supports combined queries and reads actual colors at reply time', () => {
    let current = palette
    const reply = vi.fn()
    const consume = colorStream(() => current, reply)
    consume(bytes('\x1b]10;?;?\x07'))
    current = {
      foreground: { r: 220, g: 228, b: 222 },
      background: { r: 28, g: 36, b: 32 },
    }
    consume(bytes('\x1b]11;?\x07'))
    expect(reply.mock.calls.map(([value]) => value)).toEqual([
      foreground,
      background,
      '\x1b]11;rgb:1c1c/2424/2020\x1b\\',
    ])
  })
  it.each([
    '\x1b]0;title\x1b\\',
    '\x1b]11;#ffffff\x07',
    '\x1b]110;?\x07',
    '\x1b]12;?\x07',
    '\x1b]11;?\x18\x07',
    '\x1b]11;?\x1a\x07',
    '\x1b]11;?\x1b[0m\x07',
    `\x1b]11;${'x'.repeat(100000)}?\x07`,
  ])(
    'ignores other commands, cancellation and malformed or oversized OSC',
    query => {
      const reply = vi.fn()
      const consume = colorStream(() => palette, reply)
      consume(bytes(query))
      expect(reply).not.toHaveBeenCalled()
      consume(bytes('\x1b]11;?\x07'))
      expect(reply).toHaveBeenCalledExactlyOnceWith(background)
    }
  )
  it.each(['P', '_', '^', 'X'])(
    'does not answer apparent queries embedded inside an ESC %s control string',
    command => {
      const reply = vi.fn()
      const consume = colorStream(() => palette, reply)
      consume(bytes(`\x1b${command}data\x1b]11;?\x07`))
      expect(reply).not.toHaveBeenCalled()
      consume(bytes('\x1b\\\x1b]11;?\x07'))
      expect(reply).toHaveBeenCalledExactlyOnceWith(background)
    }
  )
  it('does not answer when the native terminal has been retired', () => {
    const reply = vi.fn()
    colorStream(() => null, reply)(bytes('\x1b]11;?\x07'))
    expect(reply).not.toHaveBeenCalled()
  })
})
