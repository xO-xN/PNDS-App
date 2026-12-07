/* global window, setTimeout, structuredClone */
globalThis.verifyBrowserEntry = async function () {
  const assert = (value, message) => {
    if (!value) throw new Error(message)
  }
  const wait = async (predicate, description) => {
    const deadline = Date.now() + 30000
    do {
      const result = await predicate()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 25))
    } while (Date.now() < deadline)
    throw new Error(description)
  }
  const phase = (name, value = {}) =>
    window.webkit.messageHandlers.result.postMessage({ phase: name, ...value })
  const view = window
  await wait(
    () => view.document.querySelectorAll('.group-tile').length === 4,
    'ASBS score choices'
  )
  view.document.querySelector('.group-tile').click()
  await wait(
    () => view.document.querySelector('.number-tile'),
    'ASBS part choice'
  )
  view.document.querySelector('.number-tile').click()
  await wait(
    () =>
      view.document.querySelector('.preparation-cue')?.dataset.state ===
      'ready',
    'selected part reuses prepared bytes'
  )
  await wait(() => {
    void view.__asbsAdvance(0)
    return view.__asbsEvidence.drawn.some(p => p.endsWith('A1P1.png'))
  }, 'real first bitmap')
  const before = structuredClone(view.__asbsEvidence)
  assert(
    !before.decoded.some(p => p.endsWith('A1P15.png')),
    'middle page already decoded'
  )
  const control = view.io(view.location.origin)
  let state
  control.on('state', value => {
    state = value
  })
  control.on('connect', () => {
    control.emit('monitor')
    control.emit('claim')
  })
  await wait(
    () => state?.conductor?.claimed && state.conductor.id === control.id,
    'actual conductor claim'
  )
  control.emit('start')
  await wait(() => state?.timeline?.state === 'playing', 'actual ASBS timeline')
  await new Promise(resolve => setTimeout(resolve, 100))
  const token = view.fixtureToken,
    timeOrigin = view.performance.timeOrigin
  const main = view.__asbsSockets[0]
  const packets = view.__asbsEvidence.positions
  main.disconnect()
  await view.__asbsAdvance(2000)
  await wait(
    () => view.document.querySelector('.signal-cue'),
    'same-context loss continues autonomously'
  )
  main.connect()
  await wait(
    () => main.connected && view.__asbsEvidence.positions > packets,
    'same-context actual transport recovers'
  )
  await view.__asbsAdvance(0)
  await wait(
    () => !view.document.querySelector('.signal-cue'),
    'same performance realigns'
  )
  assert(
    view.fixtureToken === token && view.performance.timeOrigin === timeOrigin,
    'same-context recovery rebuilt document'
  )
  phase('prepared', { before, sameContextRecovery: true })
  await wait(() => !main.connected, 'direct performance stopped')
  control.close()
  phase('offline-start', { clock: view.performance.now() })
  const origin = view.performance.timeOrigin
  for (
    let tick = 0;
    tick < 6000 && !view.document.querySelector('.finished-cue');
    tick++
  )
    await view.__asbsAdvance(500)
  for (let tick = 0; tick < 30; tick++) await view.__asbsAdvance(0)
  phase('offline-end', { clock: view.performance.now() })
  const after = view.__asbsEvidence
  assert(
    view.performance.timeOrigin === origin &&
      after.document === before.document,
    'ASBS document changed on Host loss'
  )
  assert(
    after.drawn.some(p => p.endsWith('A1P15.png')) &&
      after.drawn.some(p => p.endsWith('A1end.png')),
    'real part did not reach previously undecoded middle and ending'
  )
  assert(
    after.resourceRequests.length === before.resourceRequests.length,
    'scroll requested Host bytes'
  )
  assert(
    view.document.querySelector('.finished-cue'),
    'actual follow engine did not finish'
  )
  return {
    passed: true,
    actualAsbs: true,
    before,
    after,
    hostStopped: true,
    sameDocument: true,
  }
}
