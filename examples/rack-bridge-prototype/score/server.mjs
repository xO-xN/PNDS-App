import http from 'node:http'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { URL } from 'node:url'
import { openBridge } from './bridge.mjs'

const read = file => readFile(new URL(file, import.meta.url), 'utf8')
const manifest = JSON.parse(await read('manifest.json'))
const base = JSON.parse(await read('signals.json'))
const page = await read('panel.html')
const modeArg = process.argv.indexOf('--audio-mode')
if (modeArg >= 0 && process.argv[modeArg + 1] !== 'external')
  throw new Error('Rack Bridge Lab requires External mode')
const target = process.env.PNDS_OSC_TARGET || manifest.audio.standaloneTarget
const bridge = await openBridge({ project: manifest.id, target, ports: base })
const { performerPort, monitorPort } = manifest.scoreServer
const servers = []
const modes = {
  base,
  expanded: [
    ...base,
    { id: 'gain', name: 'Master Gain', dir: 'out', kind: 'gain' },
    { id: 'aux', name: 'Aux CV', dir: 'in', kind: 'cv' },
  ],
  revised: [...base]
    .reverse()
    .filter(p => p.id !== 'hold')
    .map(p => (p.id === 'level' ? { ...p, name: 'Brightness' } : p)),
}
let layout = 'base'
function json(res, code, body) {
  res.writeHead(code, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}
async function handle(req, res) {
  if (req.method === 'GET' && req.url === '/__pnds/health')
    return json(res, 200, {
      status: 'ready',
      projectId: manifest.id,
      audioMode: 'external',
      audio: { status: 'ready', target, error: null },
      scoreServer: { performerPort, monitorPort, error: null },
    })
  if (req.method === 'GET' && req.url === '/state')
    return json(res, 200, { ...bridge.state(), layout })
  if (req.method === 'GET' && req.url.split('?')[0] === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
    return
  }
  if (
    req.method === 'POST' &&
    req.url === '/control' &&
    req.headers['content-type'] === 'application/json'
  ) {
    if (
      req.headers.origin &&
      req.headers.origin !== 'http://' + req.headers.host
    )
      return json(res, 403, { error: 'origin' })
    try {
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > 1024) return json(res, 413, { error: 'too large' })
      }
      const data = JSON.parse(body)
      if (Object.hasOwn(modes, data.layout)) {
        bridge.configure(modes[data.layout])
        layout = data.layout
      } else bridge.set(data.id, data.value)
      return json(res, 200, { ok: true })
    } catch {
      return json(res, 400, { error: 'Invalid control' })
    }
  }
  json(res, 404, { error: 'Not found' })
}
async function close() {
  for (const server of servers) {
    server.closeAllConnections()
    server.close()
  }
  await bridge.close()
}
try {
  for (const port of [performerPort, monitorPort]) {
    const server = http.createServer((req, res) => {
      void handle(req, res).catch(() => res.destroy())
    })
    servers.push(server)
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '0.0.0.0', resolve)
    })
  }
} catch (error) {
  await close()
  throw error
}
let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    if (!stopping) {
      stopping = true
      void close()
    }
  })
