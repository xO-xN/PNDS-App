import assert from 'node:assert/strict'
import console from 'node:console'
import { readFile } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// Run against the score unpacked by roundtrip.py and its private, already patched Rack.
const dir = process.argv[2]
const { openBridge } = await import(pathToFileURL(join(dir, 'bridge.mjs')).href)
const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
const bridge = await openBridge({
  project: manifest.id,
  target: process.env.PNDS_OSC_TARGET,
  ports: JSON.parse(await readFile(join(dir, 'signals.json'), 'utf8')),
})
async function until(predicate) {
  const start = performance.now()
  while (!predicate()) {
    assert.ok(
      performance.now() - start < 5000,
      'Rack did not return the expected CV'
    )
    await delay(5)
  }
}
try {
  await until(() => bridge.state().online)
  assert.equal(bridge.state().rateHz, 100)
  await until(() => Number.isFinite(bridge.state().returnHz))
  let changes = 0
  let last = bridge.state().inputs.meter
  const start = performance.now()
  while (performance.now() - start < 2000) {
    bridge.stageCV('level', (performance.now() - start) / 250)
    const v = bridge.state().inputs.meter
    if (Number.isFinite(v) && v !== last) changes++
    last = v
    await delay(2)
  }
  const measured = (changes * 1000) / (performance.now() - start)
  assert.ok(measured >= 35, 'Expected at least 35 distinct VCA readings/s')
  console.log(
    `100 Hz ramp: ${bridge.state().returnHz} Rack replies/s, ${measured.toFixed(1)} distinct VCA return values/s`
  )
  for (const v of [3.141, 3.142]) {
    bridge.stageCV('level', v)
    await until(() => Math.abs(bridge.state().inputs.meter - v / 2) < 0.00001)
  }
} finally {
  await bridge.close()
}
