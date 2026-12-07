/* global module, process */

// The project's direct data plane. Requests without a run binding are ordinary
// browser traffic. Run-bound native requests may only reach this performance.
const namespace = '/__pnds/venue'
const runHeader = 'x-pnds-performance-id'

function hostPeer(request) {
  const socket = request.socket
  const address = value => value?.replace(/^::ffff:/, '')
  const remote = address(socket.remoteAddress)
  return remote !== undefined && remote === address(socket.localAddress)
}

function createDirectParticipation({ ready, projectId }) {
  const performanceId = process.env.PNDS_PARTICIPATION_RUN_ID || null
  const matching = request =>
    request.headers[runHeader] === undefined ||
    request.headers[runHeader] === performanceId
  const active = () => performanceId !== null && ready()
  const reject = (response, status) => {
    response.writeHead(status, { 'Cache-Control': 'no-store' })
    response.end()
  }
  const guard = (request, response, next) => {
    if (!matching(request)) return reject(response, 409)
    if (request.headers[runHeader])
      response.setHeader('Cache-Control', 'no-store')
    next()
  }
  const hostOnly = (request, response, next) => {
    if (performanceId && !hostPeer(request)) return reject(response, 403)
    next()
  }
  function install(app) {
    app.use(guard)
    app.get('/__pnds/performance', (_request, response) => {
      if (!active()) return reject(response, 404)
      response.setHeader('Cache-Control', 'no-store')
      response.json({ performanceId, projectId })
    })
    app.get(namespace, (request, response) => {
      if (!active() || request.query.pndsPerformanceId !== performanceId)
        return reject(response, 409)
      response.set({
        'Cache-Control': 'no-store',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      })
      response.type('html').send(`<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>PNDS</title>
<style>html,body{width:100%;height:100%;margin:0}body{background:#101019;color:#b8acff}main{position:relative;width:100%;height:100%;overflow:hidden}i{position:absolute;width:clamp(12px,4vmin,48px);aspect-ratio:1;border-radius:50%;background:currentColor;transform:translate(-50%,-50%)}</style>
</head><body><main id="pnds-venue"></main><script src="/socket.io/socket.io.js"></script><script src="/pnds-venue.js"></script></body></html>`)
    })
  }
  function attach(io, snapshot) {
    io.engine.use(guard)
    // A venue transport cannot also connect to the score or control namespace.
    const rejectObserver = (socket, next) =>
      socket.handshake.query.pndsPerformanceId === undefined
        ? next()
        : next(new Error('Venue connection'))
    io.use(rejectObserver)
    const venue = io.of(namespace)
    venue.use((socket, next) =>
      active() && socket.handshake.query.pndsPerformanceId === performanceId
        ? next()
        : next(new Error('Performance changed'))
    )
    venue.on('connection', socket => socket.emit('pnds:venue', snapshot()))
    return {
      publish: () => venue.emit('pnds:venue', snapshot()),
    }
  }
  function hostMonitor(socket) {
    if (!performanceId) return true
    const request = socket.request
    const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '')
    return (
      (peer === '127.0.0.1' || peer === '::1') &&
      hostPeer(request) &&
      request.headers['x-pnds-local-monitor'] === '1'
    )
  }
  return { install, attach, hostOnly, hostMonitor }
}

module.exports = { createDirectParticipation }
