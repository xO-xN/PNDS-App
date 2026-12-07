import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

it('reports the Blank projection ready after drawing the first valid picture', () => {
  const script = readFileSync(
    'src-tauri/resources/direct-participation/venue.js',
    'utf8'
  )
  const handlers = new Map<string, (message?: unknown) => void>()
  const replaceChildren = vi.fn()
  const postMessage = vi.fn()
  runInNewContext(script, {
    URL,
    location: { href: 'http://localhost/__pnds/venue?pndsPerformanceId=show' },
    document: { querySelector: () => ({ replaceChildren }) },
    window: { parent: { postMessage }, addEventListener: vi.fn() },
    io: () => ({
      on: (event: string, handler: (message?: unknown) => void) =>
        handlers.set(event, handler),
    }),
  })
  const picture = handlers.get('pnds:venue')
  if (!picture) throw new Error('Expected a venue subscription')
  handlers.get('connect')?.()
  picture({ points: null })
  expect(postMessage.mock.calls).toEqual([
    [
      { type: 'pnds:venue-connection', performanceId: 'show', connected: true },
      '*',
    ],
  ])

  postMessage.mockClear()
  picture({ points: [] })
  expect(replaceChildren).toHaveBeenCalledBefore(postMessage)
  expect(postMessage).toHaveBeenLastCalledWith(
    { type: 'pnds:venue-ready', performanceId: 'show' },
    '*'
  )
  picture({ points: [] })
  expect(postMessage).toHaveBeenCalledTimes(1)
})
