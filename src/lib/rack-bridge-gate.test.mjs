import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'

const score = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../examples/rack-bridge-prototype/score'
)
const read = name => readFileSync(resolve(score, name), 'utf8')
const ports = JSON.parse(read('signals.json'))

it.each(['before', 'during'])(
  'keeps Gate clicks alternating when a read started %s a write returns late',
  async timing => {
    const dom = new JSDOM(read('panel.html'), { runScripts: 'outside-only' })
    const w = dom.window
    const gate = w.document.getElementById('hold')
    let nextRead, finishRead, finishWrite
    let held = 0
    const commands = []
    w.setTimeout = callback => {
      nextRead = callback
    }
    w.fetch = async (path, options) => {
      if (path === 'control') {
        const { value } = JSON.parse(options.body)
        commands.push(value)
        await new Promise(resolve => (finishWrite = resolve))
        held = value
        return { ok: true }
      }
      const snapshot = {
        online: true,
        rateHz: 100,
        ports,
        layout: 'base',
        unavailable: [],
        outputs: { hold: held },
        inputs: {},
      }
      await new Promise(resolve => (finishRead = resolve))
      return { ok: true, json: async () => snapshot }
    }
    try {
      runInContext(
        w.document.querySelector('script').textContent,
        dom.getInternalVMContext()
      )
      expect(gate.disabled).toBe(true)
      finishRead()
      await tick()
      // WebKit cancels a mouse click if its hit-tested text node disappears between down and up.
      const pressedLabel = gate.firstChild
      nextRead()
      finishRead()
      await tick()
      expect(gate.firstChild === pressedLabel).toBe(true)
      if (timing === 'before') nextRead()
      gate.click()
      expect(gate.textContent).toBe('Gate 开启')
      await tick()
      if (timing === 'during') nextRead()
      finishWrite()
      await tick()
      finishRead()
      await tick()
      expect(gate.getAttribute('aria-pressed')).toBe('true')
      gate.click()
      await tick()
      expect(commands).toEqual([1, 0])
      expect(gate.textContent).toBe('Gate 关闭')
      finishWrite()
      await tick()

      // A later change from the other panel must still be reflected here.
      held = 1
      nextRead()
      finishRead()
      await tick()
      expect(gate.getAttribute('aria-pressed')).toBe('true')
      expect(gate.textContent).toBe('Gate 开启')
      expect(gate.firstChild === pressedLabel).toBe(true)
    } finally {
      w.close()
    }
  }
)

it('sends the latest unsent Level on each side of a Gate or Trigger, including 1 mV edits', async () => {
  const dom = new JSDOM(read('panel.html'), { runScripts: 'outside-only' })
  const w = dom.window
  const el = id => w.document.getElementById(id)
  const sent = []
  let release
  w.setTimeout = () => 0
  w.fetch = async (path, options) => {
    if (path === 'state')
      return {
        ok: true,
        json: async () => ({
          online: true,
          rateHz: 100,
          returnHz: 99,
          ports,
          layout: 'base',
          unavailable: [],
          outputs: { level: 1.233 },
          inputs: { meter: 0.6165 },
        }),
      }
    sent.push(JSON.parse(options.body))
    if (sent.length === 1) await new Promise(resolve => (release = resolve))
    return { ok: true }
  }
  function drag(volts) {
    el('level').value = volts
    el('level').dispatchEvent(new w.Event('input'))
  }
  try {
    runInContext(
      w.document.querySelector('script').textContent,
      dom.getInternalVMContext()
    )
    await tick()
    expect(el('level').step).toBe('0.01')
    expect(el('fine').value).toBe('1.233')
    expect(el('returns').textContent).toContain('0.6165 V')
    expect(el('returnRate').textContent).toContain('99')
    expect(el('rate')).toBeNull()
    drag(1.01)
    await tick()
    drag(2.01)
    drag(2.02)
    el('hold').click()
    drag(3.01)
    el('fine').value = '3.142'
    el('fine').dispatchEvent(new w.Event('change'))
    el('hit').click()
    el('hit').click()
    el('fine').value = '3.1425'
    el('fine').dispatchEvent(new w.Event('change'))
    expect(el('fine').value).toBe('3.142')
    release()
    await tick()
    expect(sent).toEqual([
      { id: 'level', value: 1.01 },
      { id: 'level', value: 2.02 },
      { id: 'hold', value: 1 },
      { id: 'level', value: 3.142 },
      { id: 'hit', value: 1 },
      { id: 'hit', value: 1 },
    ])
  } finally {
    w.close()
  }
})

it('distinguishes an unavailable return on an old patch from a connected input at zero volts', async () => {
  const dom = new JSDOM(read('panel.html'), { runScripts: 'outside-only' })
  const w = dom.window
  w.setTimeout = () => 0
  w.fetch = async () => ({
    ok: true,
    json: async () => ({
      online: true,
      ports: [
        ...ports,
        { id: 'textureReturn', dir: 'in', kind: 'cv', name: 'Texture Return' },
      ],
      layout: 'base',
      outputs: {},
      inputs: { meter: 0 },
      unavailable: ['textureReturn'],
    }),
  })
  try {
    runInContext(
      w.document.querySelector('script').textContent,
      dom.getInternalVMContext()
    )
    await tick()
    const readings = Object.fromEntries(
      [...w.document.querySelectorAll('#returns dt')].map(term => [
        term.textContent,
        term.nextElementSibling.textContent,
      ])
    )
    expect(readings.Return).toBe('0.0000 V')
    expect(readings['Texture Return']).toBe('未分配')
  } finally {
    w.close()
  }
})
