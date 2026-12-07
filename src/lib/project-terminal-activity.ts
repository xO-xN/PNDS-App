export type TerminalActivity = 'unknown' | 'idle' | 'working' | 'blocked'

const MAX_RECORDS = 64
const reportValue = /^[A-Za-z0-9_.,+/=-]*$/
const idSegment = /^[A-Za-z0-9_.+-]{1,32}$/
const utf8 = new TextDecoder('utf-8', { fatal: true })

function validId(id: string): boolean {
  const segments = id.split('/')
  return (
    id.length <= 128 &&
    segments.length <= 8 &&
    segments.every(segment => idSegment.test(segment))
  )
}

function validText(value: string, limit: number): boolean {
  if (value.length > Math.ceil(limit / 3) * 4) return false
  try {
    const binary = atob(value)
    if (binary.length > limit) return false
    const text = utf8.decode(
      Uint8Array.from(binary, char => char.charCodeAt(0))
    )
    for (const char of text) {
      const code = char.charCodeAt(0)
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false
    }
    return true
  } catch {
    return false
  }
}

function readReport(payload: string) {
  let state = ''
  let id = ''
  for (const pair of payload.split(':')) {
    const delimiter = pair.indexOf('=')
    if (delimiter < 1) continue
    const key = pair.slice(0, delimiter).trim()
    const value = pair.slice(delimiter + 1).trim()
    if (key.length > 16 || (key === 'id' && !validId(value))) return null
    if (!/^[a-z]+$/.test(key) || !reportValue.test(value)) continue
    switch (key) {
      case 'id':
        id = value
        break
      case 'state':
        state = value
        break
      case 'app':
        if (value.length > 32) return null
        break
      case 'title':
        if (!validText(value, 192)) return null
        break
      case 'msg':
        if (!validText(value, 2048)) return null
        break
    }
  }
  return { id, state }
}

/** The live activity of one terminal, including any separately reported work. */
export function createProjectTerminalActivity() {
  // The app displays its own localized copy. Free text from the PTY is discarded.
  const records = new Map<string, Exclude<TerminalActivity, 'unknown'>>()
  return {
    report(payload: string) {
      const report = readReport(payload)
      if (!report) return
      const { id, state } = report
      if (state === 'clear') {
        if (id === '') records.clear()
        else
          for (const key of records.keys())
            if (key === id || key.startsWith(`${id}/`)) records.delete(key)
        return
      }
      if (
        state !== 'working' &&
        state !== 'blocked' &&
        state !== 'idle' &&
        state !== 'done' &&
        state !== 'error'
      )
        return
      records.delete(id)
      records.set(
        id,
        state === 'working' || state === 'blocked' ? state : 'idle'
      )
      if (records.size > MAX_RECORDS) {
        const oldest = records.keys().next()
        if (!oldest.done) records.delete(oldest.value)
      }
    },
    reset() {
      records.clear()
    },
    current(): TerminalActivity {
      let activity: TerminalActivity = records.size ? 'idle' : 'unknown'
      for (const state of records.values()) {
        if (state === 'blocked') return state
        if (state === 'working') activity = state
      }
      return activity
    },
  }
}
