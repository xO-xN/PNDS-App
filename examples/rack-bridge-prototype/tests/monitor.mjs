import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { JSDOM } from 'jsdom'

const origin = 'http://127.0.0.1:6879/'
const response = await globalThis.fetch(origin)
assert.ok(response.ok)
const dom = new JSDOM(await response.text(), {
  url: origin,
  runScripts: 'outside-only',
})
const w = dom.window
w.fetch = (path, options) => globalThis.fetch(new URL(path, origin), options)
const find = id => w.document.getElementById(id)
async function until(predicate) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(50)
  }
  assert.fail('Monitor did not display ' + predicate.toString())
}
try {
  w.eval(w.document.querySelector('script[type="module"]').textContent)
  await until(() => find('online').textContent === 'Rack 已连接')
  find('level').value = '8.01'
  find('level').dispatchEvent(new w.Event('input'))
  await until(() => find('returns').textContent.includes('4.0050 V'))
  find('fine').value = '3.141'
  find('fine').dispatchEvent(new w.Event('change'))
  await until(() => find('returns').textContent.includes('1.5705 V'))
  find('fine').value = '3.142'
  find('fine').dispatchEvent(new w.Event('change'))
  await until(() => find('returns').textContent.includes('1.5710 V'))
  find('hold').click()
  await until(() => find('returns').textContent.includes('开启'))
  find('hold').click()
  await until(() => find('returns').textContent.includes('关闭'))
  find('layout').value = 'revised'
  find('layout').dispatchEvent(new w.Event('change'))
  await until(
    () => find('levelLabel').textContent === 'Brightness' && find('hold').hidden
  )
  find('layout').value = 'base'
  find('layout').dispatchEvent(new w.Event('change'))
  await until(
    () => find('levelLabel').textContent === 'Level' && !find('hold').hidden
  )
} finally {
  w.close()
}
