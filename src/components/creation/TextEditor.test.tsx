import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { act, fireEvent, render, screen, waitFor } from '@/test/test-utils'
import { editorView, editText } from '@/test/text-editor'
import { TextBuffer } from '@/lib/text-buffer'
import { TextEditor } from './TextEditor'

function Draft({ buffer }: { buffer: TextBuffer }) {
  const [text, setText] = useState(buffer.text)
  return <TextEditor buffer={buffer} value={text} onChange={setText} />
}

beforeEach(() => vi.clearAllMocks())

describe('reusable text editing surface', () => {
  it('replaces in the draft with a separate undo step and retains history and selection across remounts', () => {
    const buffer = new TextBuffer('const wave = "潮汐"\n// 潮汐', 'score.js')
    const first = render(<Draft buffer={buffer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Find and replace' }))
    fireEvent.change(
      screen.getByRole('searchbox', { name: 'Find in current file' }),
      { target: { value: '潮汐' } }
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Replace with' }), {
      target: { value: '波浪' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }))
    expect(buffer.selectedText).toBe('潮汐')
    fireEvent.click(screen.getByRole('button', { name: 'Replace all' }))
    expect(buffer.text).toBe('const wave = "波浪"\n// 波浪')
    first.unmount()
    render(<Draft buffer={buffer} />)
    fireEvent.click(screen.getByRole('button', { name: 'Undo draft edit' }))
    expect(buffer.text).toBe('const wave = "潮汐"\n// 潮汐')
    expect(buffer.selectedText).toBe('潮汐')
    fireEvent.click(screen.getByRole('button', { name: 'Redo draft edit' }))
    expect(buffer.text).toBe('const wave = "波浪"\n// 波浪')
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'leaves Enter and Escape to the input method while finding text (%j)',
    composition => {
      const buffer = new TextBuffer('one two one', 'notes.txt')
      render(<Draft buffer={buffer} />)
      fireEvent.click(screen.getByRole('button', { name: 'Find and replace' }))
      const search = screen.getByRole('searchbox', {
        name: 'Find in current file',
      })
      fireEvent.change(search, { target: { value: 'one' } })
      const selection = buffer.selection

      expect(fireEvent.keyDown(search, { key: 'Enter', ...composition })).toBe(
        true
      )
      expect(buffer.selection).toEqual(selection)
      expect(fireEvent.keyDown(search, { key: 'Escape', ...composition })).toBe(
        true
      )
      expect(search).toHaveFocus()

      fireEvent.keyDown(search, { key: 'Enter' })
      expect(buffer.selectedText).toBe('one')
      fireEvent.keyDown(search, { key: 'Escape' })
      expect(search).not.toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: 'notes.txt' })).toHaveFocus()
    }
  )

  it('navigates lines and changes indentation from the compact tools menu without losing the selection', async () => {
    const user = userEvent.setup()
    const buffer = new TextBuffer('first\nsecond\nthird', 'unknown.xyz')
    render(<Draft buffer={buffer} />)
    expect(screen.getByText('Plain text · UTF-8')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Go to line' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'More editing tools' }))
    await user.click(screen.getByRole('menuitem', { name: 'Go to line' }))
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Line number' })).toHaveFocus()
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Line number' }), {
      target: { value: '3' },
    })
    const form = screen
      .getByRole('textbox', { name: 'Line number' })
      .closest('form')
    if (!form) throw new Error('Expected line navigation form')
    fireEvent.submit(form)
    expect(buffer.selection).toEqual({ from: 13, to: 13 })
    await user.click(screen.getByRole('button', { name: 'More editing tools' }))
    await user.click(screen.getByRole('menuitem', { name: 'Indent selection' }))
    expect(buffer.text).toBe('first\nsecond\n  third')
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'unknown.xyz' })).toHaveFocus()
    )
    await user.click(screen.getByRole('button', { name: 'More editing tools' }))
    await user.click(
      screen.getByRole('menuitem', { name: 'Unindent selection' })
    )
    expect(buffer.text).toBe('first\nsecond\nthird')
    const editor = screen.getByRole('textbox', { name: 'unknown.xyz' })
    fireEvent.keyDown(editor, { key: 'Escape' })
    expect(editorView(editor).state.doc.lines).toBe(3)
  })

  it('resets history on external adoption while keeping the new text read-only', async () => {
    const user = userEvent.setup()
    const buffer = new TextBuffer('saved', 'score.scd')
    const view = render(<TextEditor buffer={buffer} value="saved" />)
    editText(screen.getByRole('textbox', { name: 'score.scd' }), 'my draft')
    expect(buffer.canUndo).toBe(true)
    view.rerender(
      <TextEditor buffer={buffer} value="external" resetKey={1} readOnly />
    )
    expect(buffer.text).toBe('external')
    expect(buffer.canUndo).toBe(false)
    expect(
      screen.getByRole('button', { name: 'Undo draft edit' })
    ).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Find and replace' }))
    expect(screen.queryByRole('textbox', { name: 'Replace with' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('history was reset')
    await user.click(screen.getByRole('button', { name: 'More editing tools' }))
    expect(
      screen.getByRole('menuitem', { name: 'Indent selection' })
    ).toHaveAttribute('aria-disabled', 'true')
  })

  it('groups controlled composition transactions into one undo without mixing another buffer', () => {
    const buffer = new TextBuffer('title: ', 'notes.md')
    render(<Draft buffer={buffer} />)
    const view = editorView(screen.getByRole('textbox', { name: 'notes.md' }))
    act(() => {
      view.dispatch({
        changes: { from: 7, insert: '潮' },
        userEvent: 'input.type.compose',
      })
      view.dispatch({
        changes: { from: 8, insert: '汐' },
        userEvent: 'input.type.compose',
      })
    })
    expect(buffer.text).toBe('title: 潮汐')
    fireEvent.click(screen.getByRole('button', { name: 'Undo draft edit' }))
    expect(buffer.text).toBe('title: ')
    fireEvent.click(screen.getByRole('button', { name: 'Redo draft edit' }))
    expect(buffer.text).toBe('title: 潮汐')
  })

  it('routes delivered native undo and redo input intents through the same buffer history', () => {
    const buffer = new TextBuffer('saved', 'notes.txt')
    render(<Draft buffer={buffer} />)
    const editor = screen.getByRole('textbox', { name: 'notes.txt' })
    editText(editor, 'draft')
    const undo = new InputEvent('beforeinput', {
      inputType: 'historyUndo',
      bubbles: true,
      cancelable: true,
    })
    act(() => editor.dispatchEvent(undo))
    expect(undo.defaultPrevented).toBe(true)
    expect(buffer.text).toBe('saved')
    act(() =>
      editor.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'historyRedo',
          bubbles: true,
          cancelable: true,
        })
      )
    )
    expect(buffer.text).toBe('draft')
  })
})
