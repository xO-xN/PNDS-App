import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import { afterEach, expect, it } from 'vitest'

const source = readFileSync(
  resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../docs/prototypes/nameless-nightmare-monitor.html'
  ),
  'utf8'
)
let preview

function openPrototype() {
  preview = new JSDOM(source, { runScripts: 'outside-only' })
  const window = preview.window
  const noop = () => undefined
  window.HTMLCanvasElement.prototype.getContext = () => ({
    beginPath: noop,
    moveTo: noop,
    arc: noop,
    bezierCurveTo: noop,
    fill: noop,
    stroke: noop,
    fillRect: noop,
    drawImage: noop,
    getImageData: () => ({ data: new Uint8ClampedArray(128 * 64 * 4) }),
    putImageData: noop,
  })
  runInContext(
    window.document.querySelector('script').textContent,
    preview.getInternalVMContext()
  )

  const dials = [...window.document.querySelectorAll('.encoder')]
  for (const dial of dials) {
    dial.setPointerCapture = noop
    dial.querySelector('.dial-scale').getBoundingClientRect = () =>
      new window.DOMRect(0, 0, 80, 80)
  }
  const key = (dial, name) => {
    const event = new window.KeyboardEvent('keydown', {
      key: name,
      cancelable: true,
    })
    dial.dispatchEvent(event)
    return event
  }
  const pointer = (dial, type, x, y) => {
    const event = new window.PointerEvent(type, {
      pointerId: 1,
      clientX: x,
      clientY: y,
      cancelable: true,
    })
    dial.dispatchEvent(event)
    return event
  }
  return { window, dials, key, pointer }
}

afterEach(() => {
  preview?.window.close()
})

const value = dial => dial.getAttribute('aria-valuetext')
const ticks = dial => [...dial.querySelectorAll('.dial-mark')]
const angle = dial => Number.parseFloat(dial.style.getPropertyValue('--angle'))

it('positions the dials on the current scene, the available parameter stops, and the saved value', () => {
  const {
    window,
    dials: [scene, parameter, energy],
    key,
    pointer,
  } = openPrototype()
  expect(ticks(scene)).toHaveLength(10)
  expect(ticks(scene)[6].hasAttribute('data-current')).toBe(true)
  expect(ticks(parameter)).toHaveLength(5)
  expect(value(parameter)).toBe('Ring')
  expect(angle(parameter)).toBe(135)
  expect(angle(energy)).toBe(81)

  key(scene, 'Home')
  expect(value(scene)).toBe('Sun')
  expect(ticks(parameter)).toHaveLength(1)
  expect(parameter.getAttribute('aria-disabled')).toBe('true')
  expect(angle(parameter)).toBe(0)
  expect(key(parameter, 'ArrowRight').defaultPrevented).toBe(false)
  expect(value(parameter)).toBe('TimeFlow')
  expect(window.document.getElementById('energy-range').textContent).toBe(
    '−100…+100'
  )
  expect(energy.querySelector('.dial-zero').hidden).toBe(false)
  expect(angle(energy)).toBe(0)

  // Tapping the right side of the scene scale selects Neptune.
  expect(pointer(scene, 'pointerdown', 76, 40).defaultPrevented).toBe(true)
  pointer(scene, 'pointerup', 76, 40)
  pointer(scene, 'lostpointercapture', 76, 40)
  expect(value(scene)).toBe('Neptune')
  expect(ticks(parameter)).toHaveLength(6)
  expect(parameter.getAttribute('aria-disabled')).toBe('false')
  expect(value(parameter)).toBe('Primary')
  expect(energy.querySelector('.dial-zero').hidden).toBe(true)
  expect(window.document.getElementById('energy-range').textContent).toBe(
    '0…100'
  )

  key(scene, 'ArrowLeft')
  key(scene, 'ArrowLeft')
  key(parameter, 'End')
  expect(value(scene)).toBe('Saturn')
  expect(value(energy)).toBe('80')
  expect(angle(energy)).toBe(81)
})

it('adapts the same drag distance to the active range and fills from zero in signed mode', () => {
  const {
    window,
    dials: [scene, , energy],
    key,
    pointer,
  } = openPrototype()
  const drag = x => {
    pointer(energy, 'pointerdown', 40, 40)
    pointer(energy, 'pointermove', x, 40)
    pointer(energy, 'pointerup', x, 40)
    pointer(energy, 'lostpointercapture', x, 40)
    expect(energy.hasAttribute('data-dragging')).toBe(false)
  }

  key(energy, 'Home')
  drag(100)
  expect(value(energy)).toBe('25')
  key(scene, 'Home')
  drag(-20)
  expect(value(energy)).toBe('-50')
  const scale = energy.querySelector('.dial-range')
  expect(scale.style.getPropertyValue('--fill-start')).toBe('67.5deg')
  expect(scale.style.getPropertyValue('--fill-end')).toBe('135deg')

  energy.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -20 }))
  expect(value(energy)).toBe('-48')
  key(energy, 'End')
  expect(angle(energy)).toBe(135)
  expect(scale.style.getPropertyValue('--fill-start')).toBe('135deg')
  expect(scale.style.getPropertyValue('--fill-end')).toBe('270deg')
})
