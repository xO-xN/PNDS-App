import { describe, expect, it, vi } from 'vitest'
import { createProjectTerminalActivity } from './project-terminal-activity'
import { createProjectTerminalOscReader } from './project-terminal-osc'

describe('OSC 7501 program status', () => {
  it.each(['\x07', '\x1b\\'])(
    'recognizes a query and report at every output packet boundary (%j)',
    end => {
      const bytes = new TextEncoder().encode(
        `中文\x1b]7501;?${end}\x1b]7501;state=working:app=codex${end}`
      )
      for (let split = 0; split <= bytes.length; split++) {
        const read = createProjectTerminalOscReader()
        const observe = vi.fn()
        read(bytes.subarray(0, split), observe)
        read(bytes.subarray(split), observe)
        expect(
          observe.mock.calls.map(([command, payload]) => [command, payload])
        ).toEqual([
          [7501, '?'],
          [7501, 'state=working:app=codex'],
        ])
      }
    }
  )

  it('ignores nested, oversized and cancelled status sequences and reads later reports', () => {
    const read = createProjectTerminalOscReader()
    const observe = vi.fn()
    const bytes = new TextEncoder().encode(
      [
        '\x1bP\x1b]7501;?\x07\x1b\\',
        `\x1b]7501;state=working:msg=${'x'.repeat(4096)}\x1b\\`,
        '\x1b]7501;state=idle\x18\x07',
        '\x1b]7501;state=blocked:app=claude-code\x07',
      ].join('')
    )
    for (const byte of bytes) read(Uint8Array.of(byte), observe)
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      7501,
      'state=blocked:app=claude-code',
      1
    )
  })

  it('keeps child activity after a root report and clears only the addressed branch', () => {
    const status = createProjectTerminalActivity()
    expect(status.current()).toBe('unknown')
    status.report('state=working:app=codex')
    expect(status.current()).toBe('working')
    status.report('state=working:id=review')
    status.report('state=idle:state=blocked:id=review/checks:kind=permission')
    status.report('state=done:app=codex')
    expect(status.current()).toBe('blocked')
    status.report('state=clear:id=review/checks')
    expect(status.current()).toBe('working')
    status.report('state=clear:id=review')
    expect(status.current()).toBe('idle')
    status.report('state=clear')
    expect(status.current()).toBe('unknown')
  })

  it('rejects invalid reports without changing a previously reported state', () => {
    const status = createProjectTerminalActivity()
    status.report('state=working')
    for (const report of [
      'state=suspended',
      'state=clear:id=',
      'state=clear:id=invalid//path',
      'state=clear:id=with space',
      'state=clear:title=YWJjCg==',
      'state=clear:msg=YQ..',
      `state=clear:msg=${'YWJj'.repeat(684)}`,
      `state=clear:app=${'x'.repeat(33)}`,
    ]) {
      status.report(report)
      expect(status.current()).toBe('working')
    }
    status.report('unknown=xyz: state = error :title=5bel56iL')
    expect(status.current()).toBe('idle')
  })
})
