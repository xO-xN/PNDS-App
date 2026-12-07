import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import * as osc from '../../src-tauri/resources/shared-libraries/node/node_modules/osc-min/dist/index.js'

vi.mock('node:timers', () => {
  const timers = {
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: handle => globalThis.clearTimeout(handle),
  }
  return { ...timers, default: timers }
})

it('paces continuous CV, preserves immediate edges, and measures accepted Rack replies', async () => {
  vi.useFakeTimers()
  const socket = new EventEmitter()
  const sent = []
  socket.send = bytes =>
    sent.push(JSON.parse(osc.fromBuffer(bytes).args[0].value))
  socket.bind = (_port, _host, ready) => ready()
  socket.close = done => done()
  vi.spyOn(dgram, 'createSocket').mockReturnValue(socket)
  let lateBy = 0
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now() + lateBy)
  const path = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../src-tauri/resources/shared-libraries/node/node_modules/osc-min/dist/index.js'
  )
  vi.stubEnv('PNDS_SHARED_LIBRARIES', JSON.stringify({ 'osc-min': { path } }))
  let bridge
  try {
    const { openBridge } =
      await import('../../examples/rack-bridge-prototype/score/bridge.mjs')
    const ports = ['cv', 'gate', 'trigger'].map(kind => ({
      id: kind,
      kind,
      name: kind,
      dir: 'out',
    }))
    bridge = await openBridge({
      project: 'test',
      target: '127.0.0.1:3333',
      ports,
    })
    const reply = n =>
      socket.emit(
        'message',
        osc.toBuffer({
          address: '/score/rack/v1/return',
          args: [
            {
              type: 'string',
              value: JSON.stringify({
                run: sent[0].run,
                peer: 'rack',
                n,
                values: {},
              }),
            },
          ],
        }),
        { address: '127.0.0.1', port: 3333 }
      )
    vi.advanceTimersByTime(1000)
    expect(sent).toHaveLength(100)
    expect(bridge.state().online).toBe(false)
    reply(1)
    for (let i = 1; i <= 100; i++) {
      bridge.stageCV('cv', -2)
      bridge.set('cv', i / 1000)
      vi.advanceTimersByTime(10)
      expect(sent.at(-1).values.cv).toBe(i / 1000)
      reply(i + 1)
      reply(i + 1)
    }
    expect(sent).toHaveLength(200)
    expect(bridge.state()).toMatchObject({
      online: true,
      rateHz: 100,
      returnHz: 100,
    })
    expect(() => bridge.stageCV('gate', 1)).toThrow()
    expect(() => bridge.stageCV('trigger', 1)).toThrow()
    bridge.set('cv', 3.142)
    bridge.set('gate', 1)
    bridge.set('trigger', 1)
    expect(sent.slice(-2).map(f => f.values)).toEqual([
      { cv: 3.142, gate: 10 },
      { cv: 3.142, gate: 10, trigger: 1 },
    ])
    vi.advanceTimersByTime(1000)
    expect(sent).toHaveLength(302)
    expect(bridge.state()).toMatchObject({ online: false, returnHz: null })
    // A callback arriving 2 ms late shortens the next wait by 2 ms.
    lateBy = 2
    vi.advanceTimersByTime(10)
    vi.advanceTimersByTime(8)
    expect(sent).toHaveLength(304)
    // A long pause resumes with one current state, with no catch-up burst.
    lateBy += 500
    vi.advanceTimersByTime(10)
    vi.advanceTimersByTime(9)
    expect(sent).toHaveLength(305)
  } finally {
    await bridge?.close()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
