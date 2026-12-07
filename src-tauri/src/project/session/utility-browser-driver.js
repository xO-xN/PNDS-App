/* global setTimeout, document, window, URL */
// Actual installed utility pages in an ordinary browser; no native identity headers.
globalThis.verifyBrowserEntry = async function () {
  const { id, version } = globalThis.FIXTURE_UTILITY
  const pause = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms))
  const wait = async (test, label) => {
    const end = Date.now() + 15000
    while (!test()) {
      if (Date.now() > end)
        throw Error(
          `${id}: ${label}; ${document.querySelector('[data-pnds-status]')?.textContent}`
        )
      await pause()
    }
  }
  const win = window
  if (win.PNDS_PARTICIPATION || document.querySelector('iframe'))
    throw Error('Unexpected Host waiting page')
  const resource = name => new URL(name, win.location.href)
  let claimKey, identity, behavior
  if (id === 'multichannel-signal-generator') {
    const tone = win.document.querySelector('#rack button'),
      master = win.document.getElementById('master'),
      channel = win.document.getElementById('channel-volume-1')
    await wait(() => tone && !tone.disabled, 'server-authoritative controls')
    const channelBounds = channel.getBoundingClientRect()
    const phoneControls = {
      viewportWidth: win.innerWidth,
      channelWidth: channelBounds.width,
      channelHeight: channelBounds.height,
      gridColumns: win.getComputedStyle(
        win.document.getElementById('channel-volumes')
      ).gridTemplateColumns,
    }
    master.value = '300'
    master.dispatchEvent(new win.Event('input', { bubbles: true }))
    tone.click()
    channel.value = '400'
    channel.dispatchEvent(new win.Event('input', { bubbles: true }))
    let state
    for (let attempt = 0; attempt < 100; attempt++) {
      state = await (await win.fetch(resource('api/state'))).json()
      if (
        state.masterValue === 0.3 &&
        state.tones[0].on &&
        state.tones[0].volume === 0.4
      )
        break
      await pause()
    }
    if (
      state.masterValue !== 0.3 ||
      !state.tones[0].on ||
      state.tones[0].volume !== 0.4
    )
      throw Error('Actual tone/master controls did not reach Host')
    behavior = {
      toneChannelAndMasterControls: true,
      runId: state.runId,
      phoneControls,
    }
  } else if (id === 'local-network-diagnostics') {
    const socket = win.io(win.location.origin, {})
    let state
    socket.on(win.PNDS.events.state, next => {
      state = next
    })
    await wait(() => socket.connected, 'actual observer connection')
    socket.emit(win.PNDS.events.diagStart)
    identity = win.eval('clientId')
    await wait(
      () => state?.diag?.clients?.[identity]?.metrics?.samples >= 3,
      'real performer probe/ack measurements'
    )
    behavior = {
      performerId: identity,
      metrics: state.diag.clients[identity].metrics,
    }
    claimKey = win.PNDS.tokenKey
    socket.close()
  } else if (id === 'telematic-network-diagnostics') {
    await wait(
      () =>
        win.document.getElementById('f-node') &&
        win.document.getElementById('map-svg'),
      'actual map and diagnostic controls'
    )
    const socket = win.io(win.location.origin, {})
    let state
    socket.on(win.PNDS.events.state, next => {
      state = next
    })
    await wait(
      () => socket.connected && state,
      'actual internet diagnostic state'
    )
    if (state.configured || state.leg !== null || state.overall !== null)
      throw Error('Unconfigured local fixture claimed a public HUB measurement')
    if (!win.document.getElementById('land-layer').childElementCount)
      throw Error('Bundled land geometry did not render')
    behavior = {
      actualDiagnosticSnapshot: true,
      localMapRendered: true,
      hubConfigured: false,
      internetMeasurementClaimed: false,
    }
    socket.close()
  } else {
    await wait(
      () => win.document.querySelector('.capture-guide'),
      'actual capture guide'
    )
    await wait(
      () => Number.isInteger(win.eval('deviceId')),
      'assigned sensor device'
    )
    identity = win.eval('deviceId')
    claimKey = win.PNDS.tokenKey
    if (win.isSecureContext !== false)
      throw Error('LAN HTTP fixture unexpectedly became a secure context')
    if (!/HTTPS/.test(win.document.querySelector('.capture-guide').textContent))
      throw Error('HTTP capture limitation is missing')
    if (win.navigator.mediaDevices?.getUserMedia)
      throw Error('Insecure LAN unexpectedly exposes media capture')
    const phases = []
    const projectResource = win.eval('resource')
    // Load the actual worker/runtime/models without acquiring a camera or
    // fabricating sensor samples. Unsupported engines report their real limit.
    const model = win.eval('createHandposeModel')(
      {
        maxHands: 1,
        runtime: 'tfjs',
        modelType: 'lite',
        detectorModelUrl: projectResource(
          'vendor/handpose/detector/model.json'
        ),
        landmarkModelUrl: projectResource(
          'vendor/handpose/landmark/model.json'
        ),
      },
      phase => phases.push(phase)
    )
    await model.ready
    model.dispose()
    behavior = {
      deviceId: identity,
      insecureHttpExplained: true,
      actualWorkerModelsLoaded: true,
      phases,
      hardwareCaptureVerified: false,
    }
  }
  if (claimKey && !win.localStorage.getItem(claimKey))
    throw Error(`${id}: direct browser claim missing`)
  return { passed: true, id, version, behavior, direct: true }
}
