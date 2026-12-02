import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { EditorView, type ViewUpdate } from '@codemirror/view';
import { itemLink, itemNumber, type ItemSummary } from '../shared/project-items';
import type { Execute } from './execute-command';
import { Icon } from './Icon';
import { ProjectReferenceToken, referenceIcon } from './ProjectReferenceToken';
import { itemKinds, itemStatuses } from './ProjectMarkdown';
import { placePopover } from './popover-position';

type Mention = { start: number; end: number; text: string };
type SearchResult = { projectId: string; query: string; items?: ItemSummary[] };

function mentionAt(editor: EditorView): Mention | null {
  const { empty, head } = editor.state.selection.main;
  if (!empty || !editor.hasFocus || editor.state.readOnly) return null;
  const before = editor.state.sliceDoc(Math.max(0, head - 82), head);
  const match = /(?:^|[\s(])@([^\n@\[\]()]{0,80})$/.exec(before);
  if (!match) return null;
  const start = head - match[1].length - 1;
  // A token's label can contain @. Only a visible text range starts a search.
  let insideToken = false;
  for (const atomic of editor.state.facet(EditorView.atomicRanges)) {
    atomic(editor).between(start, head, (from, to, range) => {
      if (from < head && to > start && range.spec.widget instanceof ProjectReferenceToken) insideToken = true;
    });
  }
  return insideToken ? null : { start, end: head, text: match[1] };
}

function caretRect(editor: EditorView, caret: number, popup: HTMLElement) {
  const anchor = editor.coordsAtPos(caret, -1), bounds = editor.scrollDOM.getBoundingClientRect();
  if (!anchor || !bounds.width || anchor.top < bounds.top - 1 || anchor.bottom > bounds.bottom + 1) return null;
  const x = Math.max(bounds.left + 1, Math.min(anchor.left, bounds.right - 1));
  const hit = document.elementsFromPoint(x, (anchor.top + anchor.bottom) / 2).find(element => !popup.contains(element));
  if (!hit || !editor.contentDOM.contains(hit)) return null;
  return new DOMRect(anchor.left, anchor.top, 0, anchor.bottom - anchor.top);
}

export function useProjectReferencePicker({ projectId, documentId, execute, view, value, disabled = false }: {
  projectId?: string; documentId?: string; execute?: Execute; view: RefObject<EditorView | null>; value: string; disabled?: boolean;
}) {
  const available = !!projectId && !!execute;
  const enabled = available && !disabled;
  const source = useRef({ projectId, execute, enabled });
  source.current = { projectId, execute, enabled };
  const popup = useRef<HTMLDivElement>(null), listId = useId(), failureId = useId(), dismissed = useRef(false);
  const [mention, setMention] = useState<(Mention & { projectId: string }) | null>(null);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selected, setSelected] = useState(0), [retry, setRetry] = useState(0);
  const [notice, setNotice] = useState(''), [positioned, setPositioned] = useState(false);
  const expanded = enabled && !!mention && mention.projectId === projectId;
  const visible = expanded && positioned;
  const currentResult = expanded && result?.projectId === projectId && result?.query === mention?.text ? result : null;
  const choices = currentResult?.items ?? [];
  const selectedOption = choices[selected];
  const activeOption = visible && selectedOption ? listId + '-' + selected : undefined;
  const failed = !!currentResult && !currentResult.items;

  function dismiss() { dismissed.current = true; setMention(null); setResult(null); setPositioned(false); }

  useEffect(() => { if (!enabled) dismiss(); }, [enabled]);
  useEffect(() => {
    if (!expanded || !mention) return;
    let cancelled = false;
    setResult(null); setSelected(0); setNotice('');
    const timer = setTimeout(async () => {
      try {
        const text = mention.text.trim();
        const reply = await source.current.execute?.({ type: 'search_project_items', projectId: mention.projectId,
          query: { text, limit: documentId ? 21 : 20 } }, undefined, { handleFailure: 'caller' });
        // Automatic saves can otherwise make the document match its own unfinished @ query.
        const items = reply?.projectItems?.items.filter(item => item.id !== documentId ||
          `${itemNumber(item)} ${item.title}`.toLowerCase().includes(text.toLowerCase())).slice(0, 20);
        if (!cancelled) setResult({ projectId: mention.projectId, query: mention.text, items });
      } catch {
        if (!cancelled) setResult({ projectId: mention.projectId, query: mention.text });
      }
    }, 150);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [projectId, documentId, expanded, mention?.text, retry]);

  function observe(update: ViewUpdate) {
    if (!update.docChanged && !update.selectionSet && !update.focusChanged) return;
    if (update.docChanged || update.focusChanged && !update.view.hasFocus) dismissed.current = false;
    const project = source.current.projectId;
    const next = source.current.enabled && !dismissed.current && project ? mentionAt(update.view) : null;
    setMention(current => {
      if (!next || !project) return null;
      return current?.projectId === project && current.start === next.start && current.end === next.end && current.text === next.text
        ? current : { ...next, projectId: project };
    });
  }

  function choose(item: ItemSummary) {
    const editor = view.current;
    const current = editor && expanded && !dismissed.current && mentionAt(editor);
    if (!editor || !current || !mention || current.start !== mention.start || current.text !== mention.text) return;
    const insert = itemLink(mention.projectId, item) + ' ';
    const transaction = editor.state.update({ changes: { from: current.start, to: current.end, insert },
      selection: { anchor: current.start + insert.length }, userEvent: 'input.complete', scrollIntoView: true });
    if (!transaction.docChanged) {
      setNotice('加入引用后会超过输入上限。');
      return;
    }
    editor.dispatch(transaction);
    editor.focus();
  }

  function retrySearch() { setResult(null); setRetry(value => value + 1); }

  const keydown = useRef<(event: KeyboardEvent, editor: EditorView) => boolean>(() => false);
  keydown.current = (event, editor) => {
    if (!enabled || dismissed.current || !mentionAt(editor) || event.isComposing || editor.composing || event.keyCode === 229) return false;
    if (event.key === 'Escape') { event.stopPropagation(); dismiss(); return true; }
    if (!popup.current?.matches(':popover-open')) return event.key === 'Enter';
    const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
    if (!modified && choices.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      setSelected(index => (index + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length);
      return true;
    }
    if (event.key !== 'Enter') return false;
    if (failed) retrySearch();
    else if (selectedOption) choose(selectedOption);
    return true;
  };

  const caret = mention?.end;
  useLayoutEffect(() => {
    const editor = view.current, panel = popup.current;
    if (!expanded || caret === undefined || !editor || !panel) return;
    let frame = 0;
    const place = () => {
      const anchor = caretRect(editor, caret, panel);
      if (!anchor) {
        if (panel.matches(':popover-open')) panel.hidePopover();
        setPositioned(false);
        return;
      }
      placePopover(panel, anchor, 288, 240);
      if (!panel.matches(':popover-open')) panel.showPopover();
      setPositioned(true);
    };
    const update = (event: Event) => {
      if (event.target instanceof Node && panel.contains(event.target)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !editor.dom.contains(event.target) && !panel.contains(event.target)) dismiss();
    };
    place();
    // The editor can finish scrolling the caret into view after this render.
    frame = requestAnimationFrame(place);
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
    const panel = popup.current, option = panel?.querySelector('[aria-selected=true]');
    if (!panel || !option) return;
    const bounds = panel.getBoundingClientRect(), row = option.getBoundingClientRect();
    if (row.bottom > bounds.bottom) panel.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) panel.scrollTop += row.top - bounds.top;
  }, [currentResult, selected]);

  const attributes = useMemo<Record<string, string>>(() => {
    if (!available) return {};
    const attrs: Record<string, string> = { 'aria-autocomplete': 'list', 'aria-haspopup': 'listbox' };
    if (visible) attrs['aria-controls'] = listId;
    if (activeOption) attrs['aria-activedescendant'] = activeOption;
    if (visible && failed) attrs['aria-describedby'] = failureId;
    return attrs;
  }, [available, visible, listId, activeOption, failed, failureId]);

  return { observe, keydown, dismiss, attributes, panel: expanded &&
    <div ref={popup} popover="manual" className="reference-results anchored-popover">
      <div className="reference-options" role="listbox" id={listId} aria-label="引用搜索结果">
        {choices.map((item, index) => <button key={item.id} id={listId + '-' + index} type="button" role="option" aria-selected={index === selected}
          tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <Icon name={referenceIcon(item.kind)} size={16} />
          <span className="reference-option-title"><strong>{itemNumber(item)} · {item.title}</strong>
            {item.path && <small className="reference-path" title={item.path}>{item.path}</small>}
          </span>
          <small className="reference-option-meta">{itemKinds[item.kind]}{item.kind !== 'document' && ` · ${itemStatuses[item.status]}`}</small>
        </button>)}
      </div>
      {notice && <p role="status">{notice}</p>}
      {!currentResult && <p role="status">正在查找…</p>}
      {failed && <div className="reference-retry">
        <p id={failureId} role="status">暂时无法读取引用。<span className="visually-hidden">按 Enter 重试。</span></p>
        <button type="button" className="text-button" tabIndex={-1} aria-keyshortcuts="Enter" onMouseDown={event => event.preventDefault()} onClick={retrySearch}>重试</button>
      </div>}
      {!notice && currentResult?.items?.length === 0 && <p role="status">没有匹配的工作项</p>}
    </div> };
}
