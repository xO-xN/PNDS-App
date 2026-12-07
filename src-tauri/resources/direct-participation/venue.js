/* global io, URL, location, document, window */
const performanceId = new URL(location.href).searchParams.get(
  'pndsPerformanceId'
)
const venue = document.querySelector('#pnds-venue')
let pictureReady = false
const socket = io('/__pnds/venue', {
  query: { pndsPerformanceId: performanceId },
  transports: ['websocket'],
})
const report = connected =>
  window.parent.postMessage(
    { type: 'pnds:venue-connection', performanceId, connected },
    '*'
  )
socket.on('connect', () => report(true))
socket.on('disconnect', () => report(false))
socket.on('connect_error', () => report(false))
socket.on('pnds:venue', ({ points }) => {
  if (!Array.isArray(points)) return
  venue.replaceChildren(
    ...points.map(({ x, y }) => {
      const point = document.createElement('i')
      point.style.left = `${x * 100}%`
      point.style.top = `${y * 100}%`
      return point
    })
  )
  if (!pictureReady) {
    pictureReady = true
    window.parent.postMessage({ type: 'pnds:venue-ready', performanceId }, '*')
  }
})
window.addEventListener('message', event => {
  if (event.source !== window.parent || event.data?.type !== 'pnds:theme')
    return
  const palette = event.data.palette
  if (palette?.bg) document.body.style.backgroundColor = palette.bg
  if (palette?.accent) document.body.style.color = palette.accent
})
