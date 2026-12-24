// @vitest-environment jsdom
// Multi-tab support: per-document CodeMirror state snapshots. One EditorView is
// reused across tabs; captureState/restoreState swap the EditorState (history,
// selection, state fields) while window-level settings stay in effect.
import { describe, it, expect } from 'vitest'
import { EditorView } from '@codemirror/view'
import { collapseOnSelectionFacet } from 'codemirror-live-markdown'
import { createEditor, type EditorController } from '../src/editor/editor'

function makeMount(): HTMLElement {
  const mount = document.createElement('div')
  document.body.appendChild(mount)
  return mount
}

function scrollerDOM(mount: HTMLElement): HTMLElement {
  const el = mount.querySelector('.cm-scroller')
  expect(el).toBeTruthy()
  return el as HTMLElement
}

function contentDOM(mount: HTMLElement): HTMLElement {
  const el = mount.querySelector('.cm-content')
  expect(el).toBeTruthy()
  return el as HTMLElement
}

function viewOf(editor: EditorController): EditorView {
  const view = EditorView.findFromDOM(editor.getDom())
  expect(view).toBeTruthy()
  return view as EditorView
}

/** Append text at the end of the document as one normal undoable edit. */
function appendText(editor: EditorController, text: string): void {
  editor.runFormatting((state) => ({
    changes: { from: state.doc.length, insert: text },
    selection: { anchor: state.doc.length + text.length },
  }))
}

describe('editor per-document workspace state', () => {
  it('captureState is non-mutating and swapping snapshots preserves independent undo/redo, selection, and scroll', () => {
    const mount = makeMount()
    const editor = createEditor(mount, { content: 'alpha', mode: 'live' })
    const changes: string[] = []
    editor.onChange((content) => changes.push(content))

    try {
      const scroller = scrollerDOM(mount)

      // Document A: edit, park the cursor mid-line, and scroll.
      appendText(editor, ' A1')
      editor.setCursor(1, 3)
      scroller.scrollTop = 240
      expect(editor.getContent()).toBe('alpha A1')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(changes).toEqual(['alpha A1'])

      const snapshotA = editor.captureState()
      // Capturing must not mutate or rebuild anything observable.
      expect(editor.getContent()).toBe('alpha A1')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(scroller.scrollTop).toBe(240)
      expect(snapshotA.mode).toBe('live')
      expect(snapshotA.wrap).toBe(true)
      expect(snapshotA.scrollTop).toBe(240)
      expect(changes).toEqual(['alpha A1'])

      // Document B through the same controller: setContent is suppressed,
      // resetHistory starts B with a clean stack, then B gets its own edit.
      editor.setContent('beta')
      editor.resetHistory()
      appendText(editor, ' B1')
      editor.setCursor(1, 2)
      scroller.scrollTop = 80
      expect(editor.getContent()).toBe('beta B1')
      expect(changes).toEqual(['alpha A1', 'beta B1'])

      const snapshotB = editor.captureState()
      expect(snapshotB.scrollTop).toBe(80)
      expect(snapshotB.mode).toBe('live')
      expect(snapshotB.wrap).toBe(true)

      // Restore A: content, selection, scroll are back and no onChange fires.
      changes.length = 0
      editor.restoreState(snapshotA)
      expect(editor.getContent()).toBe('alpha A1')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(scroller.scrollTop).toBe(240)
      expect(changes).toEqual([])
      // Undo/redo operate on A's history only.
      expect(editor.undo()).toBe(true)
      expect(editor.getContent()).toBe('alpha')
      expect(editor.redo()).toBe(true)
      expect(editor.getContent()).toBe('alpha A1')

      // Restore B independently: its own content, cursor, scroll, and history.
      changes.length = 0
      editor.restoreState(snapshotB)
      expect(editor.getContent()).toBe('beta B1')
      expect(editor.getCursor()).toEqual({ line: 1, col: 2 })
      expect(scroller.scrollTop).toBe(80)
      expect(changes).toEqual([])
      expect(editor.undo()).toBe(true)
      expect(editor.getContent()).toBe('beta')
      expect(editor.redo()).toBe(true)
      expect(editor.getContent()).toBe('beta B1')

      // Snapshot states are immutable and reusable after other tabs edited.
      changes.length = 0
      editor.restoreState(snapshotA)
      expect(editor.getContent()).toBe('alpha A1')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(scroller.scrollTop).toBe(240)
      expect(changes).toEqual([])
      expect(editor.undo()).toBe(true)
      expect(editor.getContent()).toBe('alpha')

      expect(snapshotA.state.doc.toString()).toBe('alpha A1')
      expect(snapshotB.state.doc.toString()).toBe('beta B1')
    } finally {
      editor.destroy()
      mount.remove()
    }
  })

  it('restoreState applies modeOverride and current window wrap/readOnly while preserving history and view settings', () => {
    const mount = makeMount()
    const editor = createEditor(mount, { content: '**bold**', mode: 'live', wrap: true })

    try {
      const scroller = scrollerDOM(mount)
      const content = contentDOM(mount)
      const editorDom = editor.getDom()

      // Baseline: live mode + wrapping are applied to the initial doc.
      expect(viewOf(editor).state.facet(collapseOnSelectionFacet)).toBe(true)
      expect(content.classList.contains('cm-lineWrapping')).toBe(true)

      // Document A: one undoable edit, selection inside the bold region.
      appendText(editor, ' end')
      editor.setCursor(1, 3)
      scroller.scrollTop = 120
      const snapshotA = editor.captureState()
      expect(snapshotA.mode).toBe('live')
      expect(snapshotA.wrap).toBe(true)
      expect(snapshotA.state.readOnly).toBe(false)
      expect(snapshotA.scrollTop).toBe(120)

      // Park A and change window-level settings while another doc is active.
      editor.setContent('other')
      editor.resetHistory()
      editor.setReadOnly(true)
      editor.setWrapping(false)
      editor.setFontSize(18)
      editor.setLineHeight(2)
      editor.setSpellCheck(true)
      const settingsSnapshot = editor.captureState()
      expect(settingsSnapshot.mode).toBe('live')
      expect(settingsSnapshot.wrap).toBe(false)
      expect(settingsSnapshot.state.readOnly).toBe(true)
      expect(content.classList.contains('cm-lineWrapping')).toBe(false)

      // Restore A with a per-document mode override. Window wrap/readOnly win
      // over the parked document's old extension config.
      editor.restoreState(snapshotA, 'source')
      expect(editor.getContent()).toBe('**bold** end')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(scroller.scrollTop).toBe(120)
      // Mode override rebuilt the state extensions for source mode.
      expect(viewOf(editor).state.facet(collapseOnSelectionFacet)).toBe(false)
      expect(content.textContent).toContain('**bold** end')
      // Current window wrap/readOnly were reconfigured onto the restored state.
      expect(content.classList.contains('cm-lineWrapping')).toBe(false)
      expect(content.getAttribute('contenteditable')).toBe('false')
      expect(content.getAttribute('aria-readonly')).toBe('true')
      // Window font/line-height/spellcheck settings are untouched by setState.
      expect(editorDom.style.getPropertyValue('--cm-font-size')).toBe('18px')
      expect(editorDom.style.getPropertyValue('--cm-line-height')).toBe('2')
      expect(content.style.getPropertyValue('--cm-line-height')).toBe('2')
      expect(editorDom.getAttribute('spellcheck')).toBe('true')
      expect(content.getAttribute('spellcheck')).toBe('true')
      // Closures reflect the restored per-document mode and window wrap.
      const restoredSnapshot = editor.captureState()
      expect(restoredSnapshot.mode).toBe('source')
      expect(restoredSnapshot.wrap).toBe(false)
      // The original snapshot state was not mutated by the reconfigure.
      expect(snapshotA.state.readOnly).toBe(false)
      expect(snapshotA.state.doc.toString()).toBe('**bold** end')

      // Re-enable editing (undo respects state.readOnly) and verify A's history
      // survived both the readOnly compartment and full mode/wrap reconfigures.
      editor.setReadOnly(false)
      expect(contentDOM(mount).getAttribute('contenteditable')).toBe('true')
      expect(editor.undo()).toBe(true)
      expect(editor.getContent()).toBe('**bold**')

      // Reusing the same snapshot without an override returns to its own live
      // mode while current window wrapping (false) still applies.
      editor.restoreState(snapshotA)
      expect(editor.getContent()).toBe('**bold** end')
      expect(editor.getCursor()).toEqual({ line: 1, col: 3 })
      expect(scroller.scrollTop).toBe(120)
      expect(viewOf(editor).state.facet(collapseOnSelectionFacet)).toBe(true)
      expect(contentDOM(mount).classList.contains('cm-lineWrapping')).toBe(false)
      expect(editor.captureState().mode).toBe('live')
      expect(editor.undo()).toBe(true)
      expect(editor.getContent()).toBe('**bold**')
    } finally {
      editor.destroy()
      mount.remove()
    }
  })
})
