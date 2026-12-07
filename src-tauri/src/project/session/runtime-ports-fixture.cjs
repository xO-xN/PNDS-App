const { Buffer } = require('node:buffer')
const dgram = require('node:dgram')
const fs = require('node:fs')
const http = require('node:http')
const inherited = Boolean(process.env.PNDS_RUNTIME_PORTS)
const manifest = JSON.parse(fs.readFileSync('manifest.json', 'utf8'))
const modeArg = process.argv.indexOf('--audio-mode')
const mode =
  modeArg >= 0 ? process.argv[modeArg + 1] : manifest.audio.defaultMode
const assignment = inherited
  ? JSON.parse(process.env.PNDS_RUNTIME_PORTS)
  : {
      services: [
        { role: 'performer', port: manifest.scoreServer.performerPort },
        { role: 'monitor', port: manifest.scoreServer.monitorPort },
      ],
    }
const servers = []
const behavior = fs.existsSync('behavior.json')
  ? JSON.parse(fs.readFileSync('behavior.json', 'utf8'))
  : 'normal'
const performanceId = process.env.PNDS_PARTICIPATION_RUN_ID
function runGuard(request, response, next) {
  const expected = request.headers['x-pnds-performance-id']
  if (expected !== undefined && expected !== performanceId) {
    response.writeHead(409)
    response.end()
    return
  }
  next()
}
fs.writeFileSync(
  'observed-ports.json',
  JSON.stringify(assignment.services.map(service => service.port))
)
let ready = 0
function sendFixtureNote() {
  const target = process.env.PNDS_OSC_TARGET
  const separator = target.lastIndexOf(':')
  const socket = dgram.createSocket('udp4')
  const message = Buffer.alloc(24)
  message.write('/fixture/note')
  message.write(',f', 16)
  message.writeFloatBE(0.25, 20)
  socket.send(
    message,
    Number(target.slice(separator + 1)),
    target.slice(0, separator),
    () => socket.close()
  )
}

for (const service of assignment.services || []) {
  const server = http.createServer((request, response) => {
    runGuard(request, response, () => {
      if (request.url === '/__pnds/performance' && performanceId) {
        response.setHeader('Content-Type', 'application/json')
        response.end(JSON.stringify({ performanceId, projectId: manifest.id }))
        return
      }
      if (request.url !== '/__pnds/health') {
        if (request.url === '/' && fs.existsSync('browser-page.html')) {
          response.setHeader('Content-Type', 'text/html')
          response.end(fs.readFileSync('browser-page.html'))
        } else response.end(request.url)
        return
      }
      fs.writeFileSync('health-requested', 'yes')
      response.setHeader('Content-Type', 'application/json')
      response.end(
        JSON.stringify({
          status: 'ready',
          projectId: behavior === 'wrong-project' ? 'foreign' : manifest.id,
          audioMode: behavior === 'wrong-mode' ? 'external' : mode,
          audio:
            mode === 'external'
              ? { status: 'ready', target: process.env.PNDS_OSC_TARGET }
              : { status: 'disabled' },
          scoreServer: {
            performerPort: assignment.services[0].port,
            monitorPort: assignment.services[1].port,
            runtimeRunId:
              behavior === 'wrong-health-run' ? 'old-run' : assignment.runId,
          },
        })
      )
    })
  })
  if (service.role === 'performer' && fs.existsSync('io-module.json')) {
    const { Server } = require(
      JSON.parse(fs.readFileSync('io-module.json', 'utf8'))
    )
    const io = new Server(server)
    io.engine.use(runGuard)
    io.on('connection', socket => {
      socket.on('echo', value => socket.emit('echo', value))
      const record = event =>
        fs.appendFileSync(
          'socket-events.ndjson',
          JSON.stringify({ event, id: socket.id }) + '\n'
        )
      record('connected')
      socket.on('disconnect', () => record('disconnected'))
    })
  }
  servers.push(server)
  server.listen(inherited ? { fd: service.fd } : service.port, () => {
    if (++ready !== 2) return
    if (mode === 'external') sendFixtureNote()
    if (inherited && behavior !== 'hold-report') {
      fs.writeFileSync(
        assignment.reportPath + '.tmp',
        JSON.stringify({
          version: 1,
          runId: behavior === 'wrong-report-run' ? 'old-run' : assignment.runId,
          status: behavior === 'report-error' ? 'error' : 'bound',
          services: assignment.services.map(({ role, port }) => ({
            role: behavior === 'wrong-role' ? 'monitor' : role,
            port,
          })),
        })
      )
      fs.renameSync(assignment.reportPath + '.tmp', assignment.reportPath)
    }
  })
}
process.on('SIGTERM', () => {
  for (const server of servers) server.close()
})
