import { useLayoutEffect, useRef, type CSSProperties } from 'react';
import { Annotation, Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, placeholder as editorPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, insertNewline } from '@codemirror/commands';
import { deleteReferenceBefore, projectReferenceTokens } from './ProjectReferenceToken';
import type { Execute } from './execute-command';
import { useProjectReferencePicker } from './useProjectReferencePicker';

const limit = 131072;
const externalLoad = Annotation.define<boolean>();
const defaultPlaceholder = '输入内容，使用 @ 引用 Issue 或文档';
const editingKeys = [...defaultKeymap.filter(binding => !binding.key?.endsWith('Enter')), ...historyKeymap];

interface ReferenceEditorProps {
  projectId: string; value: string; onChange(value: string): void; execute: Execute;
  label: string; id?: string; rows?: number; placeholder?: string; disabled?: boolean; submitOnEnter?: boolean;
}

export function ReferenceEditor(input: ReferenceEditorProps) {
  const { projectId, value, label, id, rows = 7, placeholder = defaultPlaceholder, disabled = false, submitOnEnter = false } = input;
  const props = useRef(input); props.current = input;
  const host = useRef<HTMLDivElement>(null), view = useRef<EditorView | null>(null), configuration = useRef(new Compartment());
  const undoHistory = useRef(new Compartment());
  const picker = useProjectReferencePicker({ projectId, execute: input.execute, view, value, disabled });

  const handleKey = useRef<(event: KeyboardEvent, editor: EditorView) => boolean>(() => false);
  handleKey.current = (event, editor) => {
    if (event.isComposing || editor.composing || event.keyCode === 229) return false;
    if (event.key === 'Backspace' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && deleteReferenceBefore(editor)) return true;
    if (submitOnEnter && event.key === 'Enter' && event.ctrlKey) {
      const { from, to } = editor.state.selection.main;
      if (editor.state.doc.length + 1 - (to - from) <= limit) insertNewline(editor);
      picker.dismiss();
      return true;
    }
    if (picker.keydown.current(event, editor)) return true;
    if (event.key !== 'Enter') return false;
    if (!submitOnEnter) return insertNewline(editor);
    const form = editor.dom.closest('form'), submitter = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submitter && !submitter.disabled) form?.requestSubmit(submitter);
    return true;
  };

  useLayoutEffect(() => {
    const editor = new EditorView({ parent: host.current!, state: EditorState.create({ doc: props.current.value, extensions: [
      undoHistory.current.of(history()), EditorView.lineWrapping, keymap.of(editingKeys),
      configuration.current.of([]), projectReferenceTokens(projectId),
      EditorState.changeFilter.of(transaction => !transaction.isUserEvent('input') || transaction.newDoc.length <= Math.max(limit, transaction.startState.doc.length)),
      Prec.highest(EditorView.domEventHandlers({ keydown(event, editor) { return handleKey.current(event, editor); } })),
      EditorView.updateListener.of(update => {
        if (update.docChanged && update.transactions.some(transaction => transaction.docChanged && !transaction.annotation(externalLoad))) {
          props.current.onChange(update.state.doc.toString());
        }
        picker.observe(update);
      }),
    ] }) });
    view.current = editor;
    return () => { view.current = null; editor.destroy(); };
  }, [projectId]);

  useLayoutEffect(() => {
    const editor = view.current;
    const source = value.replace(/\r\n?/g, '\n');
    if (editor && editor.state.doc.toString() !== source) {
      // An acknowledged send or discarded edit must not return through Undo.
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: source }, effects: undoHistory.current.reconfigure([]),
        annotations: [externalLoad.of(true), Transaction.addToHistory.of(false)] });
      editor.dispatch({ effects: undoHistory.current.reconfigure(history()) });
    }
  }, [projectId, value]);

  useLayoutEffect(() => {
    const attributes: Record<string, string> = { ...picker.attributes, role: 'textbox', 'aria-label': label, 'aria-multiline': 'true', spellcheck: 'true' };
    if (id) attributes.id = id;
    if (disabled) { attributes['aria-disabled'] = 'true'; attributes.tabindex = '-1'; }
    view.current?.dispatch({ effects: configuration.current.reconfigure([
      EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled), EditorView.contentAttributes.of(attributes), editorPlaceholder(placeholder),
    ]) });
  }, [projectId, id, label, placeholder, disabled, picker.attributes]);

  return <div className="reference-editor" style={{ '--reference-min-height': Math.max(3, rows) * 22 + 'px' } as CSSProperties}>
    <div ref={host} className="reference-editor-input" />
    {picker.panel}
  </div>;
}
