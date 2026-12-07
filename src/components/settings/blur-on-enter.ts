import type { KeyboardEvent } from 'react'

/** Run the field's blur handler when Enter finishes editing. */
export function blurOnEnter(event: KeyboardEvent<HTMLElement>) {
  const input = event.target
  if (
    event.key !== 'Enter' ||
    event.defaultPrevented ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229 ||
    !(
      input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement
    ) ||
    input.readOnly
  )
    return
  event.preventDefault()
  input.blur()
}
