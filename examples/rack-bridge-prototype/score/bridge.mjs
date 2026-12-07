import dgram from 'node:dgram'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { setTimeout, clearTimeout } from 'node:timers'
import process from 'node:process'

const shared = JSON.parse(process.env.PNDS_SHARED_LIBRARIES || '{}')['osc-min']
const osc = await import(shared ? pathToFileURL(shared.path).href : 'osc-min')
const frameAddress = '/score/rack/v1/frame'
const replyAddress = '/score/rack/v1/return'
const identifier = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/
const rateHz = 100

function validatePorts(ports) {
  const ids = new Set()
  for (const port of ports) {
    if (
      typeof port.id !== 'string' ||
      !identifier.test(port.id) ||
      ids.has(port.id) ||
      !['in', 'out'].includes(port.dir) ||
      !['cv', 'gate', 'trigger', 'gain'].includes(port.kind) ||
      (port.kind === 'gain' && port.dir !== 'out') ||
      typeof port.name !== 'string' ||
      !port.name.trim() ||
      port.name.length > 32
    )
      throw new Error('Invalid Rack port declaration')
    ids.add(port.id)
  }
  if (['in', 'out'].some(dir => ports.filter(p => p.dir === dir).length > 4))
    throw new Error('Maximum four ports per direction')
  return ports.map(p => ({ ...p }))
}

// Directions are relative to the Rack panel. CV values are volts, triggers are cumulative event counts.
export async function openBridge({ project, target, ports }) {
  if (target !== '127.0.0.1:3333')
    throw new Error('Set External OSC target to 127.0.0.1:3333')
  let schema = validatePorts(ports)
  const run = randomUUID()
  const socket = dgram.createSocket('udp4')
  let sequence = 0,
    lastReply = -Infinity,
    peer = '',
    lastSequence = -1,
    fault = null
  const inputs = new Map(),
    outputs = new Map(),
    counters = new Map()
  let unavailable = []
  let returnHz = null,
    windowStart = 0,
    replies = 0
  function send() {
    const json = JSON.stringify({
      project,
      run,
      n: ++sequence,
      ports: schema,
      values: Object.fromEntries(outputs),
    }).replace(
      /[^\x20-\x7e]/g,
      c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
    )
    const bytes = osc.toBuffer({
      address: frameAddress,
      args: [{ type: 'string', value: json }],
    })
    socket.send(bytes, 3333, '127.0.0.1')
  }
  socket.on('message', (bytes, source) => {
    if (
      source.address !== '127.0.0.1' ||
      source.port !== 3333 ||
      bytes.length > 8192
    )
      return
    try {
      const packet = osc.fromBuffer(bytes)
      if (packet.address !== replyAddress || packet.args[0]?.type !== 'string')
        return
      const frame = JSON.parse(packet.args[0].value)
      if (
        frame.run !== run ||
        typeof frame.peer !== 'string' ||
        !Number.isSafeInteger(frame.n)
      )
        return
      const now = performance.now()
      const fresh = peer !== frame.peer || now - lastReply >= 1000
      if (!fresh && frame.n <= lastSequence) return
      peer = frame.peer
      lastSequence = frame.n
      lastReply = now
      if (fresh) {
        windowStart = now
        replies = 0
        returnHz = null
      } else {
        replies++
        if (now - windowStart >= 1000) {
          returnHz = Math.round((1000 * replies) / (now - windowStart))
          windowStart = now
          replies = 0
        }
      }
      unavailable = Array.isArray(frame.unavailable) ? frame.unavailable : []
      for (const port of schema.filter(p => p.dir === 'in')) {
        const v = frame.values?.[port.id]
        if (!Number.isFinite(v)) continue
        if (port.kind === 'trigger') {
          const previous = counters.get(port.id)
          if (!fresh && previous !== undefined && v >= previous)
            inputs.set(port.id, (inputs.get(port.id) || 0) + v - previous)
          counters.set(port.id, v)
        } else inputs.set(port.id, v)
      }
    } catch {
      /* Ignore unrelated OSC on the socket. */
    }
  })
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', () => {
      socket.off('error', reject)
      resolve()
    })
  })
  socket.on('error', e => {
    fault = e.message
  })
  const period = 1000 / rateHz
  let deadline = performance.now() + period
  function tick() {
    send()
    const now = performance.now()
    deadline += period
    // Keep the original cadence through small delays, and skip missed frames after a stall.
    if (deadline <= now) deadline = now + period
    timer = setTimeout(tick, Math.ceil(deadline - now))
  }
  let timer = setTimeout(tick, period)
  function write(id, value, continuous) {
    const port = schema.find(p => p.id === id && p.dir === 'out')
    if (
      !port ||
      port.kind === 'gain' ||
      !Number.isFinite(value) ||
      (continuous && port.kind !== 'cv')
    )
      throw new Error('Invalid output')
    if (port.kind === 'trigger') outputs.set(id, (outputs.get(id) || 0) + 1)
    else if (port.kind === 'gate') outputs.set(id, value > 0 ? 10 : 0)
    else outputs.set(id, Math.min(10, Math.max(-10, value)))
    if (port.kind !== 'cv') send()
  }
  return {
    set(id, value) {
      write(id, value, false)
    },
    stageCV(id, value) {
      write(id, value, true)
    },
    configure(next) {
      const updated = validatePorts(next)
      for (const old of schema) {
        if (
          !updated.some(
            p => p.id === old.id && p.kind === old.kind && p.dir === old.dir
          )
        ) {
          outputs.delete(old.id)
          inputs.delete(old.id)
          counters.delete(old.id)
        }
      }
      schema = updated
      send()
    },
    state() {
      const online = performance.now() - lastReply < 1000
      return {
        online,
        rateHz,
        returnHz: online ? returnHz : null,
        fault,
        ports: schema,
        unavailable,
        inputs: Object.fromEntries(inputs),
        outputs: Object.fromEntries(outputs),
      }
    },
    close() {
      clearTimeout(timer)
      return new Promise(resolve => socket.close(resolve))
    },
  }
}
