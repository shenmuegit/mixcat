import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Annotation, Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap, placeholder as editorPlaceholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, insertNewline } from '@codemirror/commands';
import { itemLink, itemNumber, type ItemSummary } from '../shared/project-items';
import { Icon } from './Icon';
import { itemKinds, itemStatuses } from './ProjectMarkdown';
import { deleteReferenceBefore, projectReferenceTokens, referenceIcon } from './ProjectReferenceToken';
import type { Execute } from './execute-command';
import { placePopover } from './popover-position';

const limit = 131072;
const externalLoad = Annotation.define<boolean>();
const defaultPlaceholder = '输入内容，使用 @ 引用 Issue 或文档';
const editingKeys = [...defaultKeymap.filter(binding => !binding.key?.endsWith('Enter')), ...historyKeymap];

interface Mention { start: number; end: number; text: string; }

function mentionAt(editor: EditorView): Mention | null {
  const { empty, head } = editor.state.selection.main;
  if (!empty || !editor.hasFocus || editor.state.readOnly) return null;
  const before = editor.state.sliceDoc(Math.max(0, head - 82), head);
  const match = /(?:^|[\s(])@([^\n@\[\]()]{0,80})$/.exec(before);
  return match ? { start: head - match[1].length - 1, end: head, text: match[1] } : null;
}

function caretRect(editor: EditorView, caret: number, popup: HTMLElement) {
  const anchor = editor.coordsAtPos(caret, -1), bounds = editor.scrollDOM.getBoundingClientRect();
  if (!anchor || !bounds.width || anchor.top < bounds.top - 1 || anchor.bottom > bounds.bottom + 1) return null;
  const x = Math.max(bounds.left + 1, Math.min(anchor.left, bounds.right - 1));
  const hit = document.elementsFromPoint(x, (anchor.top + anchor.bottom) / 2).find(element => !popup.contains(element));
  if (!hit || !editor.contentDOM.contains(hit)) return null;
  return new DOMRect(anchor.left, anchor.top, 0, anchor.bottom - anchor.top);
}

interface ReferenceEditorProps {
  projectId: string; value: string; onChange(value: string): void; execute: Execute;
  label: string; id?: string; rows?: number; placeholder?: string; disabled?: boolean; submitOnEnter?: boolean;
}

export function ReferenceEditor(input: ReferenceEditorProps) {
  const { projectId, value, label, id, rows = 7, placeholder = defaultPlaceholder, disabled = false, submitOnEnter = false } = input;
  const props = useRef(input); props.current = input;
  const host = useRef<HTMLDivElement>(null), view = useRef<EditorView | null>(null), configuration = useRef(new Compartment());
  const undoHistory = useRef(new Compartment());
  const list = useRef<HTMLDivElement>(null), listId = useId(), dismissed = useRef(false);
  const [mention, setMention] = useState<Mention | null>(null);
  const [result, setResult] = useState<{ projectId: string; query: string; items: ItemSummary[] } | null>(null);
  const [selected, setSelected] = useState(0), [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const expanded = !!mention && !disabled;
  const choices = result && result.projectId === projectId && result.query === mention?.text ? result.items : [];

  function dismiss() { dismissed.current = true; setMention(null); setResult(null); }

  useEffect(() => {
    if (!expanded || !mention) return;
    let cancelled = false;
    setLoading(true); setResult(null); setSelected(0); setNotice('');
    const timer = setTimeout(async () => {
      try {
        const reply = await props.current.execute({ type: 'search_project_items', projectId, query: { text: mention.text.trim(), limit: 20 } }, undefined, { handleFailure: 'caller' });
        if (cancelled) return;
        if (reply?.projectItems) setResult({ projectId, query: mention.text, items: reply.projectItems.items });
        else setNotice('暂时无法读取引用。');
      } catch {
        if (!cancelled) setNotice('暂时无法读取引用。');
      } finally { if (!cancelled) setLoading(false); }
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [projectId, expanded, mention?.text]);

  function choose(item: ItemSummary) {
    const editor = view.current;
    const current = !dismissed.current && editor && mentionAt(editor);
    if (!editor || !current || !mention || current.start !== mention.start || current.text !== mention.text) return;
    const insert = itemLink(projectId, item) + ' ';
    if (editor.state.doc.length - (current.end - current.start) + insert.length > limit) {
      setNotice('加入引用后会超过输入上限。');
      return;
    }
    editor.dispatch({ changes: { from: current.start, to: current.end, insert }, selection: { anchor: current.start + insert.length },
      userEvent: 'input.complete', scrollIntoView: true });
    editor.focus();
  }

  const handleKey = useRef<(event: KeyboardEvent, editor: EditorView) => boolean>(() => false);
  handleKey.current = (event, editor) => {
    if (event.isComposing || editor.composing || event.keyCode === 229) return false;
    if (event.key === 'Backspace' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && deleteReferenceBefore(editor)) return true;
    if (submitOnEnter && event.key === 'Enter' && event.ctrlKey) {
      const { from, to } = editor.state.selection.main;
      if (editor.state.doc.length + 1 - (to - from) <= limit) insertNewline(editor);
      dismiss();
      return true;
    }
    const picking = !dismissed.current && !!mentionAt(editor);
    if (picking) {
      if (event.key === 'Escape') { dismiss(); return true; }
      if (choices.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        setSelected(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length);
        return true;
      }
      if (choices[selected] && event.key === 'Enter') { choose(choices[selected]); return true; }
    }
    if (event.key === 'Enter') {
      if (!submitOnEnter) return picking || insertNewline(editor);
      if (!picking) {
        const form = editor.dom.closest('form'), submitter = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
        if (submitter && !submitter.disabled) form?.requestSubmit(submitter);
      }
      return true;
    }
    return false;
  };

  useLayoutEffect(() => {
    const editor = new EditorView({ parent: host.current!, state: EditorState.create({ doc: props.current.value, extensions: [
      undoHistory.current.of(history()), EditorView.lineWrapping, keymap.of(editingKeys),
      configuration.current.of([]), projectReferenceTokens(projectId),
      EditorState.changeFilter.of(transaction => !transaction.isUserEvent('input') || transaction.newDoc.length <= Math.max(limit, transaction.startState.doc.length)),
      Prec.highest(EditorView.domEventHandlers({ keydown(event, editor) { return handleKey.current(event, editor); } })),
      EditorView.updateListener.of(update => {
        if (!update.docChanged && !update.selectionSet && !update.focusChanged) return;
        if (update.docChanged) {
          dismissed.current = false;
          if (update.transactions.some(transaction => transaction.docChanged && !transaction.annotation(externalLoad))) props.current.onChange(update.state.doc.toString());
        }
        if (update.focusChanged && !update.view.hasFocus) dismissed.current = false;
        const next = dismissed.current ? null : mentionAt(update.view);
        setMention(current => current?.start === next?.start && current?.end === next?.end && current?.text === next?.text ? current : next);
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
    const attributes: Record<string, string> = { role: 'combobox', 'aria-label': label, 'aria-autocomplete': 'list',
      'aria-expanded': String(expanded), 'aria-multiline': 'true', spellcheck: 'true' };
    if (id) attributes.id = id;
    if (disabled) { attributes['aria-disabled'] = 'true'; attributes.tabindex = '-1'; }
    if (expanded) {
      attributes['aria-controls'] = listId;
      if (choices[selected]) attributes['aria-activedescendant'] = listId + '-' + selected;
    }
    view.current?.dispatch({ effects: configuration.current.reconfigure([
      EditorState.readOnly.of(disabled), EditorView.editable.of(!disabled), EditorView.contentAttributes.of(attributes), editorPlaceholder(placeholder),
    ]) });
    if (disabled) setMention(null);
  }, [projectId, id, label, placeholder, disabled, expanded, listId, selected, choices.length]);

  const caret = mention?.end;
  useLayoutEffect(() => {
    const editor = view.current, popup = list.current;
    if (!expanded || caret === undefined || !editor || !popup) return;
    let frame = 0;
    const place = () => {
      const anchor = caretRect(editor, caret, popup);
      if (!anchor) { dismiss(); return; }
      placePopover(popup, anchor, 288, 240);
      if (!popup.matches(':popover-open')) popup.showPopover();
    };
    const update = (event: Event) => {
      if (event.target instanceof Node && popup.contains(event.target)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !editor.dom.contains(event.target) && !popup.contains(event.target)) dismiss();
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(editor.dom);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    document.addEventListener('pointerdown', outside);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
      document.removeEventListener('pointerdown', outside);
    };
  }, [expanded, caret, value]);

  useLayoutEffect(() => {
    const popup = list.current, option = popup?.querySelector('[aria-selected=true]');
    if (!popup || !option) return;
    const bounds = popup.getBoundingClientRect(), row = option.getBoundingClientRect();
    if (row.bottom > bounds.bottom) popup.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) popup.scrollTop += row.top - bounds.top;
  }, [choices, selected]);

  return <div className="reference-editor" style={{ '--reference-min-height': Math.max(3, rows) * 22 + 'px' } as CSSProperties}>
    <div ref={host} className="reference-editor-input" />
    {expanded && <div ref={list} popover="manual" className="reference-results anchored-popover" role="listbox" id={listId} aria-label="引用搜索结果">
      {notice && <p role="status">{notice}</p>}
      {loading ? <p role="status">正在查找…</p> : choices.length ? choices.map((item, index) => (
        <button key={item.id} id={listId + '-' + index} type="button" role="option" aria-selected={index === selected}
          tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <Icon name={referenceIcon(item.kind)} size={16} />
          <span className="reference-option-title"><strong>{itemNumber(item)} · {item.title}</strong>
            {item.path && <small className="reference-path" title={item.path}>{item.path}</small>}
          </span>
          <small>{item.kind === 'document' ? itemKinds[item.kind] : itemStatuses[item.status]}</small>
        </button>
      )) : !notice && <p>没有匹配的工作项</p>}
    </div>}
  </div>;
}
