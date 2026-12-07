type Command = 10 | 11 | 133 | 7501 | 'reset'
type ParseState =
  | 'text'
  | 'escape'
  | 'osc'
  | 'oscEscape'
  | 'string'
  | 'stringEscape'

/** Observe supported sequences without consuming or decoding the VT byte stream. */
export function createProjectTerminalOscReader() {
  let state: ParseState = 'text'
  let payload: string | null = ''
  let command: Exclude<Command, 'reset'> | null = null
  let limit = 4
  return (
    bytes: Uint8Array,
    observe: (command: Command, payload: string, end: number) => void
  ) => {
    const finish = (end: number) => {
      if (command !== null && payload !== null) observe(command, payload, end)
      state = 'text'
    }
    let end = 0
    for (const byte of bytes) {
      end++
      if (byte === 0x18 || byte === 0x1a) {
        state = 'text'
      } else if (state === 'text') {
        if (byte === 0x1b) state = 'escape'
      } else if (state === 'escape') {
        if (byte === 0x5d) {
          state = 'osc'
          command = null
          payload = ''
          limit = 4
        } else if (
          byte === 0x50 ||
          byte === 0x58 ||
          byte === 0x5e ||
          byte === 0x5f
        ) {
          state = 'string'
        } else if (byte !== 0x1b) {
          state = 'text'
          if (byte === 0x63) observe('reset', '', end)
        }
      } else if (state === 'osc') {
        if (byte === 0x07) {
          finish(end)
        } else if (byte === 0x1b) {
          state = 'oscEscape'
        } else if (payload !== null) {
          if (command === null && byte === 0x3b) {
            switch (payload) {
              case '10':
              case '11':
                command = payload === '10' ? 10 : 11
                limit = 29
                break
              case '133':
                command = 133
                limit = 28
                break
              case '7501':
                command = 7501
                // 4096 bytes minus ESC ], 7501; and the longest terminator.
                limit = 4087
                break
            }
            payload = command === null ? null : ''
          } else if (byte >= 0x20 && byte <= 0x7e && payload.length < limit) {
            payload += String.fromCharCode(byte)
          } else {
            payload = null
          }
        }
      } else if (state === 'oscEscape') {
        if (byte === 0x5c) finish(end)
        else {
          payload = null
          state = byte === 0x1b ? 'oscEscape' : 'osc'
          if (byte === 0x07) finish(end)
        }
      } else if (state === 'string') {
        if (byte === 0x1b) state = 'stringEscape'
      } else if (byte === 0x5c) state = 'text'
      else if (byte !== 0x1b) state = 'string'
    }
  }
}
