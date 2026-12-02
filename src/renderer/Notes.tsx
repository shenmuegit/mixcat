import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { moveMenuFocus, useActionMenuPosition, type MenuLocation } from './action-menu';
import { Handle, Position, ReactFlow, useNodesState, type Edge, type Node, type NodeProps, type ReactFlowInstance, type Viewport } from '@xyflow/react';
import type { AppCommand, AppReply } from '../shared/types';
import type { Note, NoteMutation, NotesSnapshot } from '../shared/notes';
import { DocumentEditorPane } from './DocumentEditorPane';
import { Dialog } from './Dialog';
import { DocumentSplitHandle } from './DocumentSplit';
import { createDocumentMedia } from './document-media';
import { useDocumentAutosave } from './document-autosave';
import { layoutNotes, noteMoveTarget, noteSubtree, type NoteMapItem, type NoteMoveGuide } from './notes-map';

type Execute = (command: AppCommand, actionId?: string) => Promise<AppReply | null>;
type Draft = { title: string; body: string; baseTitle: string; baseBody: string; source: Note };
type Confirmation = { title: string; message: string; label: string; danger: boolean; apply(): Promise<void> };
type CanvasState = { collapsed: string[]; positions: Record<string, { x: number; y: number }>; viewport?: Viewport; drawerWidth?: number };
type Side = 'left' | 'right';
type NoteNode = Node<{ note: Note; topic: NoteMapItem; collapsed: boolean; folds?: Record<Side, { count: number; collapsed: boolean }>; guide: boolean; disabled: boolean; add(id: string, side: Side): void; fold(id: string, side?: Side): void }, 'note'>;
const foldOwner = (key: string) => key.split(':')[0];
function expandNote(keys: string[], id: string, side?: Side) {
  const next = keys.filter(key => key !== id && (side ? key !== `${id}:${side}` : foldOwner(key) !== id));
  if (side && keys.includes(id)) next.push(`${id}:${side === 'left' ? 'right' : 'left'}`);
  return [...new Set(next)];
}
const topicCenterX = (topic: NoteMapItem, positions: CanvasState['positions']) => (positions[topic.id] ?? topic.position).x + topic.width / 2;
const canvasKey = 'mixcat.notes.canvas.v1';
const minNoteZoom = .000001, maxNoteZoom = 1.5;
const drawerCloseExclusions = '.notes-document-pane,.react-flow__node,.notes-context-menu,.notes-toolbar,.notes-search-results,.notes-error,.notes-map-actions,dialog';
const mediaNavigationMessage = '媒体正在插入，完成后可切换或新建笔记。';
const cleanDraft = (note: Note): Draft => ({ title: note.title, body: note.body, baseTitle: note.title, baseBody: note.body, source: note });
const isDirty = (draft: Draft) => draft.title !== draft.baseTitle || draft.body !== draft.baseBody;

function readCanvas(id: string | null): CanvasState {
  try {
    const value = JSON.parse((id ? localStorage.getItem(`${canvasKey}:${id}`) : null) ?? localStorage.getItem(canvasKey) ?? 'null');
    if (!value || !Array.isArray(value.collapsed) || !value.positions) return { collapsed: [], positions: {} };
    const finitePoint = (point: any) => point && Number.isFinite(point.x) && Number.isFinite(point.y) && Math.abs(point.x) < 100000 && Math.abs(point.y) < 100000;
    return { collapsed: value.collapsed.filter((id: unknown) => typeof id === 'string'),
      positions: Object.fromEntries(Object.entries(value.positions).filter(([, point]) => finitePoint(point))) as CanvasState['positions'],
      drawerWidth: Number.isFinite(value.drawerWidth) && value.drawerWidth > 0 && value.drawerWidth <= 100000 ? value.drawerWidth : undefined,
      viewport: finitePoint(value.viewport) && Number.isFinite(value.viewport.zoom) && value.viewport.zoom > 0 ? { ...value.viewport, zoom: Math.max(minNoteZoom, Math.min(maxNoteZoom, value.viewport.zoom)) } : undefined };
  } catch { return { collapsed: [], positions: {} }; }
}

function NoteTopic({ data }: NodeProps<NoteNode>) {
  const { note, topic } = data;
  const sides: Side[] = topic.parentId === null ? ['left', 'right'] : [topic.side];
  return <div className={`note-topic${data.guide ? ' is-guide' : ''}`} data-note-id={note.id} data-topic-kind={topic.kind} data-side={topic.side} style={{ '--topic-color': topic.color } as CSSProperties}>
    <Handle id="left-in" type="target" position={Position.Left} /><Handle id="left-out" type="source" position={Position.Left} />
    <strong title={note.title}>{note.title}</strong>
    {sides.map(side => {
      const count = data.folds?.[side].count ?? topic.descendants, collapsed = data.folds?.[side].collapsed ?? data.collapsed;
      return <span key={side} className="note-topic-controls">
        <button type="button" data-side={side} className="note-topic-add nodrag nopan" aria-label={data.folds ? `在 ${note.title} ${side === 'left' ? '左' : '右'}侧新建笔记` : `在 ${note.title} 下新建笔记`} disabled={data.disabled} onClick={event => { event.stopPropagation(); data.add(note.id, side); }} onDoubleClick={event => event.stopPropagation()}><Icon name="plus" size={14} /></button>
        {(data.folds || !!count) && <button type="button" data-side={side} className="note-topic-fold nodrag nopan" aria-expanded={count ? !collapsed : undefined} aria-label={`${collapsed ? '展开' : '折叠'} ${note.title}${data.folds ? ` ${side === 'left' ? '左' : '右'}侧` : ''} 的 ${count} 个后代笔记`} disabled={data.disabled || !count} onClick={event => { event.stopPropagation(); data.fold(note.id, data.folds ? side : undefined); }} onDoubleClick={event => event.stopPropagation()}>{collapsed ? <span>{count}</span> : <Icon name="minus" size={12} />}</button>}
      </span>;
    })}
    <Handle id="right-in" type="target" position={Position.Right} /><Handle id="right-out" type="source" position={Position.Right} />
  </div>;
}
const nodeTypes = { note: NoteTopic };

export function Notes({ active, execute, sidebar, obscured = false }: { active: boolean; execute: Execute; sidebar?: HTMLElement | null; obscured?: boolean }) {
  const executor = useRef(execute); executor.current = execute;
  const [book, setBook] = useState<NotesSnapshot>({ revision: 0, notes: [] }), bookRef = useRef(book); bookRef.current = book;
  const [loaded, setLoaded] = useState(false), [pending, setPending] = useState(false), pendingRef = useRef(false);
  const savingNote = useRef(false);
  const [error, setError] = useState(''), [status, setStatus] = useState('');
  const [failedCreation, setFailedCreation] = useState<{ id: string; parentId: string | null; beforeId?: string | null; side?: Side }>();
  const [selectedId, setSelectedId] = useState<string | null>(null), [openedId, setOpenedId] = useState<string | null>(null);
  const navigationRevision = useRef(0);
  const documentScroll = useRef<HTMLDivElement>(null);
  const noteScrollPosition = useRef<{ id: string; top: number } | null>(null);
  const restoringNoteScroll = useRef(false);
  const wasActive = useRef(active);
  const [closeRequested, setCloseRequested] = useState<string | null>(null);
  const importingMedia = useRef(new Map<string, number>()), [mediaRevision, setMediaRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({}), draftsRef = useRef(drafts); draftsRef.current = drafts;
  const [editing, setEditing] = useState(new Set<string>());
  const [search, setSearch] = useState('');
  const [menu, setMenu] = useState<(MenuLocation & { id: string }) | null>(null);
  const menuRef = useRef<HTMLDivElement>(null), menuTrigger = useRef<HTMLElement | null>(null), workspace = useRef<HTMLElement>(null);
  useActionMenuPosition(menuRef, menu);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null), confirmationRef = useRef<Confirmation | null>(null);
  const confirmationTrigger = useRef<HTMLElement | null>(null), cancelButton = useRef<HTMLButtonElement>(null), confirmationDescription = useId();
  const activeRef = useRef(active); activeRef.current = active;
  const drawerPress = useRef<{ id: string; pointerId: number; x: number; y: number; at: number } | null>(null);
  const [canvasId, setCanvasId] = useState<string | null>(() => { try { return localStorage.getItem(`${canvasKey}.selected`); } catch { return null; } });
  const canvasIdRef = useRef(canvasId); canvasIdRef.current = canvasId;
  const [canvas, setCanvas] = useState(() => readCanvas(canvasId)), canvasRef = useRef(canvas); canvasRef.current = canvas;
  const bodyRef = useRef<HTMLDivElement>(null), [bodyWidth, setBodyWidth] = useState(0);
  const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth;
  const narrowDrawer = viewportWidth > 0 && viewportWidth <= 900;
  const maxDrawerWidth = bodyWidth ? Math.max(0, bodyWidth - (narrowDrawer ? 0 : 96)) : 1050;
  const minDrawerWidth = Math.min(500, maxDrawerWidth);
  const drawerWidth = Math.round(narrowDrawer ? maxDrawerWidth : Math.max(minDrawerWidth, Math.min(maxDrawerWidth, canvas.drawerWidth ?? Math.max(750, Math.min(1050, viewportWidth * .66)))));
  const [flow, setFlow] = useState<ReactFlowInstance<NoteNode> | null>(null), initialView = useRef(false);
  const revealId = useRef<string | null>(null);
  const [guide, setGuide] = useState<NoteMoveGuide | null>(null), guideRef = useRef<NoteMoveGuide | null>(null);
  const drag = useRef<{ id: string; start: { x: number; y: number }; positions: Map<string, { x: number; y: number }>; ids: Set<string> } | null>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState<NoteNode>([]);
  const nodeSizes = nodes.map(node => `${node.id}:${node.measured?.width}:${node.measured?.height}`).join(',');
  const allNotes = book.notes.filter(note => !note.deletedAt);
  const roots = allNotes.filter(note => !note.parentId || !allNotes.some(parent => parent.id === note.parentId)).sort((a, b) => a.order - b.order);
  const visibleNotes = useMemo(() => { const ids = canvasId ? noteSubtree(book.notes, canvasId) : new Set<string>(); return book.notes.filter(note => !note.deletedAt && ids.has(note.id)); }, [book.notes, canvasId]);
  const source = book.notes.find(note => note.id === openedId && !note.deletedAt);
  const pendingCurrentMedia = !!openedId && importingMedia.current.has(openedId);
  const missingSource = !!openedId && !source && !!drafts[openedId] && (isDirty(drafts[openedId]) || pendingCurrentMedia);
  const opened = source ?? (missingSource ? drafts[openedId!].source : undefined);
  const draft = opened ? drafts[opened.id] ?? cleanDraft(opened) : undefined;
  const dirty = Object.values(drafts).some(isDirty), isEditing = !!opened && editing.has(opened.id) && !opened.deletedAt && (!missingSource || pendingCurrentMedia);
  const conflicted = !missingSource && !!opened && !!draft && isDirty(draft) && (opened.title !== draft.baseTitle || opened.body !== draft.baseBody);
  const media = useMemo(() => createDocumentMedia({ kind: 'notes' }), []);
  const map = useMemo(() => layoutNotes(visibleNotes, new Set(canvas.collapsed.filter(key => key !== canvasId)), nodes), [visibleNotes, canvas.collapsed, canvasId, nodeSizes]);
  const rootFolds = useMemo(() => {
    const groups = { left: new Set<string>(), right: new Set<string>() }, hidden = new Set<string>();
    const root = map.find(topic => topic.id === canvasId);
    if (root) for (const child of map.filter(topic => topic.parentId === root.id)) {
      const side = topicCenterX(child, canvas.positions) < topicCenterX(root, canvas.positions) ? 'left' : 'right';
      for (const id of noteSubtree(visibleNotes, child.id)) groups[side].add(id);
    }
    const info = { left: { count: groups.left.size, collapsed: canvas.collapsed.includes(canvasId!) || canvas.collapsed.includes(`${canvasId}:left`) }, right: { count: groups.right.size, collapsed: canvas.collapsed.includes(canvasId!) || canvas.collapsed.includes(`${canvasId}:right`) } };
    for (const side of ['left', 'right'] as const) if (info[side].collapsed) for (const id of groups[side]) hidden.add(id);
    return { info, hidden, groups };
  }, [map, canvasId, canvas.positions, canvas.collapsed, visibleNotes]);
  const matched = search.trim() ? allNotes.filter(note => `${note.title}\n${note.body}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) : [];
  const autosave = useDocumentAutosave(Object.entries(drafts).filter(([id, value]) => {
    const note = book.notes.find(note => note.id === id);
    return note && !note.deletedAt && isDirty(value) && value.title.trim() && note.title === value.baseTitle && note.body === value.baseBody;
  }).map(([id, value]) => ({ id, fingerprint: JSON.stringify(value) })), !loaded || pending || !!confirmation, save);
  const unsaved = dirty || autosave.savingId !== null || pending && savingNote.current || importingMedia.current.size > 0;

  function acceptBook(snapshot: NotesSnapshot) {
    if (snapshot.revision < bookRef.current.revision) return;
    bookRef.current = snapshot; setBook(snapshot);
  }
  const reload = useCallback(async () => {
    try {
      const reply = await executor.current({ type: 'get_notes' });
      if (!reply?.notes) { setError('读取笔记失败，请重试。'); return false; }
      acceptBook(reply.notes);
      setLoaded(true); return true;
    } catch (caught) { setError(`读取笔记失败：${caught instanceof Error ? caught.message : String(caught)}`); return false; }
  }, []);
  useEffect(() => {
    if (!closeRequested || pending || confirmation || menu || autosave.savingId !== null || importingMedia.current.has(closeRequested)) return;
    if (missingSource && draft && isDirty(draft)) { setCloseRequested(null); return; }
    if (active && opened?.id === closeRequested && !conflicted && !(draft && isDirty(draft) && autosave.failed)) void returnToMap();
    else setCloseRequested(null);
  }, [closeRequested, pending, confirmation, menu, autosave.savingId, autosave.failed, active, opened, conflicted, draft, missingSource, mediaRevision]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (!active || obscured || !opened || event.key !== 'Escape' || event.defaultPrevented || event.isComposing || confirmationRef.current || menu
        || document.querySelector('dialog:modal') || workspace.current?.querySelector('.cm-tooltip-autocomplete')) return;
      event.preventDefault(); event.stopPropagation(); void returnToMap();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  });
  useEffect(() => { if (active) void reload(); }, [active, reload]);
  useLayoutEffect(() => {
    const viewport = documentScroll.current, saved = noteScrollPosition.current;
    const returning = active && !wasActive.current;
    wasActive.current = active;
    if (!returning || !viewport || !saved || saved.id !== openedId) return;
    // CodeMirror measures the editor again after its hidden workspace becomes visible.
    restoringNoteScroll.current = true;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        viewport.scrollTop = saved.top;
        restoringNoteScroll.current = false;
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      restoringNoteScroll.current = false;
    };
  }, [active, openedId]);
  useEffect(() => { if (loaded && !missingSource && !roots.some(note => note.id === canvasId)) selectCanvas(roots[0]?.id ?? null); }, [loaded, book.notes, canvasId, missingSource, pending]);
  useEffect(() => { if (loaded && openedId && !opened) { setOpenedId(null); setCloseRequested(null); } }, [loaded, openedId, opened]);
  useEffect(() => { if (!active) { confirmationRef.current = null; setConfirmation(null); drawerPress.current = null; } }, [active]);
  useEffect(() => { if (!active || pending || openedId) cancelDrag(); }, [active, pending, openedId]);
  useEffect(() => {
    const cancel = () => cancelDrag();
    window.addEventListener('blur', cancel); window.addEventListener('pointercancel', cancel, true);
    return () => { window.removeEventListener('blur', cancel); window.removeEventListener('pointercancel', cancel, true); drag.current = null; guideRef.current = null; };
  }, [flow]);
  useLayoutEffect(() => {
    const body = bodyRef.current; if (!body) return;
    const update = () => setBodyWidth(body.clientWidth);
    const observer = new ResizeObserver(update); observer.observe(body); update();
    return () => observer.disconnect();
  }, [loaded]);
  useEffect(() => { if (!active || pending || menu && !book.notes.some(note => note.id === menu.id && !note.deletedAt)) setMenu(null); }, [active, pending, book.notes, menu]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const outside = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as HTMLElement)) setMenu(null); };
    const close = () => setMenu(null);
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !menuRef.current?.contains(document.activeElement)) return;
      if (event.key === 'Escape') { event.preventDefault(); setMenu(null); menuTrigger.current?.focus({ preventScroll: true }); }
      else if (event.key === 'Tab') setMenu(null);
      else moveMenuFocus(event, menuRef.current);
    };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', key);
    window.addEventListener('blur', close); window.addEventListener('scroll', close, true);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', key); window.removeEventListener('blur', close); window.removeEventListener('scroll', close, true); };
  }, [menu]);
  function showMenu(id: string, x: number, y: number, trigger: HTMLElement, anchored = false) {
    if (pendingRef.current || confirmationRef.current || !active || !bookRef.current.notes.some(note => note.id === id && !note.deletedAt)) return;
    menuTrigger.current = trigger; setSelectedId(id); setMenu({ id, x, y, anchor: anchored ? trigger : undefined });
  }
  useEffect(() => {
    setDrafts(current => {
      let next = current;
      for (const [id, value] of Object.entries(current)) {
        const fresh = book.notes.find(note => note.id === id && !note.deletedAt);
        if (loaded && !fresh && id !== openedId) {
          if (next === current) next = { ...current };
          delete next[id];
          continue;
        }
        if (fresh && !isDirty(value) && (fresh.title !== value.title || fresh.body !== value.body)) { if (next === current) next = { ...current }; next[id] = cleanDraft(fresh); }
      }
      return next;
    });
  }, [book.notes, loaded, openedId]);
  useEffect(() => {
    if (!loaded || !canvasId) return;
    try { localStorage.setItem(`${canvasKey}:${canvasId}`, JSON.stringify(canvas)); localStorage.setItem(`${canvasKey}.selected`, canvasId); }
    catch { setError('脑图视图保存失败。请检查工作台存储空间。'); }
  }, [canvas, canvasId, loaded]);
  useEffect(() => {
    void window.mixcat?.setUnsaved?.('notes', unsaved).catch(caught => setError(String(caught)));
    const guard = (event: BeforeUnloadEvent) => { if (unsaved) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', guard);
    return () => { window.removeEventListener('beforeunload', guard); void window.mixcat?.setUnsaved?.('notes', false); };
  }, [unsaved]);
  useEffect(() => { if (active && flow && !revealId.current) requestAnimationFrame(() => { if (canvasRef.current.viewport) void flow.setViewport(canvasRef.current.viewport); }); }, [active, flow]);
  useEffect(() => {
    if (!flow || !loaded || !nodes.length || nodes.some(node => !node.hidden && (!node.measured?.width || !node.measured?.height)) || initialView.current) return;
    initialView.current = true;
    if (revealId.current) return;
    const id = canvasId;
    requestAnimationFrame(() => { if (canvasIdRef.current !== id) return; if (canvasRef.current.viewport) void flow.setViewport(canvasRef.current.viewport); else void flow.fitView({ padding: .15, maxZoom: 1 }); });
  }, [flow, loaded, nodes.length, nodeSizes]);

  function selectCanvas(id: string | null) {
    if (id === canvasIdRef.current) return true;
    if (blockMediaNavigation() || pendingRef.current || confirmationRef.current) return false;
    if (canvasIdRef.current) {
      try { localStorage.setItem(`${canvasKey}:${canvasIdRef.current}`, JSON.stringify({ ...canvasRef.current, viewport: flow?.getViewport() ?? canvasRef.current.viewport })); }
      catch { setError('脑图视图保存失败。请检查工作台存储空间。'); return false; }
    }
    navigationRevision.current++; cancelDrag(); revealId.current = null; setMenu(null); setOpenedId(null); setCloseRequested(null); setSelectedId(null); setSearch('');
    canvasIdRef.current = id; initialView.current = false; setFlow(null); setNodes([]); canvasRef.current = readCanvas(id); setCanvas(canvasRef.current); setCanvasId(id);
    return true;
  }
  function rootFor(id: string) {
    let note = bookRef.current.notes.find(note => note.id === id); const seen = new Set<string>();
    while (note?.parentId && !seen.has(note.id)) { seen.add(note.id); const parent = bookRef.current.notes.find(item => item.id === note!.parentId && !item.deletedAt); if (!parent) break; note = parent; }
    return note?.id ?? null;
  }

  async function mutate(input: Omit<NoteMutation, 'request_id' | 'expected_revision'>) {
    if (pendingRef.current) return null;
    pendingRef.current = true; setPending(true); setError(''); setStatus(''); setFailedCreation(undefined);
    try {
      const reply = await executor.current({ type: 'update_note', input: { ...input, request_id: crypto.randomUUID(), expected_revision: bookRef.current.revision } });
      if (!reply?.notes) { setError('操作未完成。刷新后可核对最新内容。'); await reload(); return null; }
      acceptBook(reply.notes);
      return reply;
    } catch (caught) {
      setError(`操作未完成。${caught instanceof Error ? caught.message : String(caught)}`); await reload(); return null;
    } finally { pendingRef.current = false; setPending(false); }
  }
  function updateDraft(id: string, change: Partial<Pick<Draft, 'title' | 'body'>>) {
    const note = bookRef.current.notes.find(note => note.id === id) ?? draftsRef.current[id]?.source; if (!note) return;
    setDrafts(current => ({ ...current, [id]: { ...(current[id] ?? cleanDraft(note)), ...change } })); setStatus('');
  }
  async function save(id: string): Promise<boolean> {
    const note = bookRef.current.notes.find(note => note.id === id), value = draftsRef.current[id];
    if (!note || note.deletedAt || pendingRef.current) return false;
    if (!value || !isDirty(value)) return true;
    if (!value.title.trim()) { setError('请填写标题。'); return false; }
    if (note.title !== value.baseTitle || note.body !== value.baseBody) { setError('这份笔记已有其他修改。请核对并合并编辑内容。'); return false; }
    savingNote.current = true;
    try {
      const reply = await mutate({ operation: 'edit', id, title: value.title, body: value.body });
      const saved = reply?.notes?.notes.find(item => item.id === id); if (!saved) return false;
      const current = draftsRef.current, latest = current[id];
      if (latest) {
        const next = { ...current, [id]: { title: latest.title === value.title ? saved.title : latest.title, body: latest.body === value.body ? saved.body : latest.body, baseTitle: saved.title, baseBody: saved.body, source: saved } };
        // A close/retry can arrive before React commits the saved baseline.
        draftsRef.current = next; setDrafts(next);
      }
      setStatus('已保存'); return true;
    } finally { savingNote.current = false; }
  }
  async function toggleMode() {
    if (!opened || pendingRef.current || blockMediaNavigation()) return;
    const id = opened.id, navigation = navigationRevision.current;
    if (isEditing && !await save(id)) return;
    if (navigation !== navigationRevision.current) return;
    if (blockMediaNavigation()) return;
    const scroll = documentScroll.current, scrollTop = scroll?.scrollTop ?? 0;
    setEditing(current => { const next = new Set(current); isEditing ? next.delete(id) : next.add(id); return next; });
    requestAnimationFrame(() => requestAnimationFrame(() => { if (navigation === navigationRevision.current && scroll?.isConnected) scroll.scrollTop = scrollTop; }));
  }
  async function add(parentId: string | null = null, beforeId?: string | null, side?: Side, id: string = crypto.randomUUID()) {
    if (pendingRef.current || confirmationRef.current || blockMediaNavigation()) return;
    await mutate({ operation: 'create', id, title: '新笔记', parentId, ...(beforeId ? { beforeId } : {}) });
    const saved = bookRef.current.notes.find(note => note.id === id && !note.deletedAt);
    if (!saved) { setFailedCreation({ id, parentId, beforeId, side }); return; }
    setError('');
    if (!activeRef.current) return;
    const root = rootFor(saved.id), changedCanvas = !!root && root !== canvasIdRef.current;
    if (changedCanvas && !selectCanvas(root)) return;
    navigationRevision.current++;
    setSelectedId(id); setOpenedId(id); setEditing(current => new Set(current).add(id)); setStatus('已保存');
    if (parentId && saved.parentId === parentId) {
      const currentNodes = changedCanvas ? [] : flow?.getNodes() ?? nodes, parent = currentNodes.find(item => item.id === parentId);
      const direction = side ?? parent?.data.topic.side ?? 'right';
      const ids = noteSubtree(bookRef.current.notes, root || parentId), preview = layoutNotes(bookRef.current.notes.filter(item => ids.has(item.id) && !item.deletedAt), new Set());
      const topic = preview.find(item => item.id === parentId)!;
      const positions = { ...canvasRef.current.positions, ...Object.fromEntries(currentNodes.map(item => [item.id, item.position])) };
      const point = positions[parentId] ?? topic.position;
      const sameKind = parent?.data.topic.kind === topic.kind;
      const width = sameKind ? parent.measured?.width ?? topic.width : topic.width, height = sameKind ? parent.measured?.height ?? topic.height : topic.height;
      // Grove reserves room for a new title while its real size is being measured.
      const added = preview.find(item => item.id === id)!, reservedWidth = 240;
      const x = direction === 'left' ? point.x - reservedWidth - 64 : point.x + width + 64;
      let y = point.y + (height - added.height) / 2;
      const blockers = preview.filter(item => item.id !== id).map(item => ({ ...item, position: positions[item.id] ?? item.position })).filter(item => x < item.position.x + item.width + 64 && x + reservedWidth + 64 > item.position.x).sort((a, b) => a.position.y - b.position.y);
      for (const item of blockers) if (y < item.position.y + item.height + 24 && y + 88 + 24 > item.position.y) y = item.position.y + item.height + 24;
      positions[id] = { x, y };
      setCanvas(current => ({ ...current, positions, collapsed: expandNote(current.collapsed, parentId, parentId === root ? direction : undefined) }));
    }
    requestAnimationFrame(() => workspace.current?.querySelector<HTMLInputElement>(`[data-content-identity="note:${id}"] .document-title`)?.focus());
  }
  function open(id: string, edit = false) {
    if (blockMediaNavigation()) return;
    if (pendingRef.current && !savingNote.current) return;
    if (!bookRef.current.notes.some(note => note.id === id && !note.deletedAt)) { setError('这份笔记已删除或不存在。'); return; }
    const root = rootFor(id); if (root && root !== canvasIdRef.current && !selectCanvas(root)) return;
    navigationRevision.current++;
    setCloseRequested(null);
    setSelectedId(id); setOpenedId(id); setError(''); setStatus('');
    if (edit) setEditing(current => new Set(current).add(id));
  }
  async function returnToMap() {
    const id = opened?.id, navigation = navigationRevision.current;
    if (id && importingMedia.current.has(id)) { setCloseRequested(id); return; }
    if (pendingRef.current) { if (savingNote.current && id) setCloseRequested(id); return; }
    setCloseRequested(null);
    if (opened && isEditing && !await save(opened.id)) return;
    if (navigation !== navigationRevision.current) return;
    if (id && (importingMedia.current.has(id) || isEditing && draftsRef.current[id] && isDirty(draftsRef.current[id]))) { setCloseRequested(id); return; }
    navigationRevision.current++; setOpenedId(current => current === id ? null : current);
    if (id) setEditing(current => { const next = new Set(current); next.delete(id); return next; });
  }
  async function importNoteMedia<T>(note: Note, operation: () => Promise<T>): Promise<T> {
    const id = note.id;
    if (!draftsRef.current[id]) { const next = { ...draftsRef.current, [id]: cleanDraft(note) }; draftsRef.current = next; setDrafts(next); }
    importingMedia.current.set(id, (importingMedia.current.get(id) ?? 0) + 1); setMediaRevision(value => value + 1);
    try { return await operation(); }
    catch (caught) { setCloseRequested(current => current === id ? null : current); throw caught; }
    finally {
      // Let the shared editor insert the returned media before a queued close.
      requestAnimationFrame(() => {
        const remaining = (importingMedia.current.get(id) ?? 1) - 1;
        if (remaining) importingMedia.current.set(id, remaining); else importingMedia.current.delete(id);
        if (!remaining) setError(current => current === mediaNavigationMessage ? '' : current);
        setMediaRevision(value => value + 1);
      });
    }
  }
  function blockMediaNavigation() {
    if (!opened || !importingMedia.current.has(opened.id)) return false;
    setError(mediaNavigationMessage); return true;
  }
  function fold(id: string, side?: Side) {
    setCanvas(current => {
      const collapsed = new Set(current.collapsed), key = side ? `${id}:${side}` : id;
      if (side && collapsed.delete(id)) { collapsed.add(`${id}:left`); collapsed.add(`${id}:right`); }
      collapsed.has(key) ? collapsed.delete(key) : collapsed.add(key);
      return { ...current, positions: { ...current.positions, ...Object.fromEntries((flow?.getNodes() ?? nodes).map(node => [node.id, node.position])) }, collapsed: [...collapsed] };
    });
  }
  function reveal(id: string) {
    const root = rootFor(id); if (root && root !== canvasIdRef.current && !selectCanvas(root)) return;
    const ancestors = new Set<string>(); let item = bookRef.current.notes.find(note => note.id === id);
    while (item?.parentId && !ancestors.has(item.parentId)) { ancestors.add(item.parentId); item = bookRef.current.notes.find(note => note.id === item!.parentId); }
    setCanvas(current => ({ ...current, collapsed: current.collapsed.filter(key => !ancestors.has(key) || key === root) })); setSelectedId(id);
    revealId.current = id;
  }
  useEffect(() => {
    const item = nodes.find(node => node.id === revealId.current);
    if (!active || !flow || !item) return;
    if (item.hidden) {
      const side = rootFolds.groups.left.has(item.id) ? 'left' : rootFolds.groups.right.has(item.id) ? 'right' : null;
      if (side && canvasId && rootFolds.info[side].collapsed) setCanvas(current => ({ ...current, collapsed: expandNote(current.collapsed, canvasId, side) }));
      return;
    }
    if (!item.measured?.width) return;
    revealId.current = null;
    void flow.setCenter(item.position.x + item.measured.width / 2, item.position.y + (item.measured.height ?? 50) / 2, { zoom: Math.max(flow.getZoom(), .8), duration: 200 });
  }, [active, flow, nodes, rootFolds, canvasId]);
  function confirm(request: Confirmation) {
    if (pendingRef.current || confirmationRef.current || !activeRef.current) return;
    confirmationTrigger.current = document.activeElement as HTMLElement;
    confirmationRef.current = request; setConfirmation(request);
  }
  function finishConfirmation(accepted = false) {
    const request = confirmationRef.current; if (!request) return;
    confirmationRef.current = null; setConfirmation(null);
    if (accepted) void request.apply();
    requestAnimationFrame(() => {
      if (!activeRef.current || confirmationRef.current) return;
      const fallback = workspace.current?.querySelector<HTMLElement>('[aria-label=搜索笔记]'), trigger = accepted ? fallback : confirmationTrigger.current;
      (trigger?.isConnected && !trigger.closest('[hidden]') && !trigger.matches(':disabled') ? trigger : fallback)?.focus({ preventScroll: true });
    });
  }
  function confirmDraft(action: 'discard' | 'load' | 'merge') {
    if (!opened || !draft) return;
    const note = opened, value = draftsRef.current[note.id], revision = bookRef.current.revision;
    const title = action === 'discard' ? '放弃修改' : action === 'load' ? '载入最新内容' : '确认合并';
    confirm({ title, label: action === 'merge' ? '继续编辑' : title, danger: action !== 'merge',
      message: action === 'discard' ? '放弃当前未保存的内容？' : action === 'load' ? '放弃当前修改并读取最新内容？' : '确认已经核对最新内容并合并到当前编辑内容？',
      apply: async () => {
        if (pendingRef.current) return;
        pendingRef.current = true; setPending(true); setError('');
        try {
          if (!await reload()) return;
          if (bookRef.current.revision !== revision || draftsRef.current[note.id] !== value) { setError('笔记或编辑内容已变化，请核对后重新确认。'); return; }
          if (action === 'discard' && !bookRef.current.notes.some(item => item.id === note.id)) {
            setDrafts(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== note.id))); setOpenedId(null); return;
          }
          setDrafts(current => ({ ...current, [note.id]: action === 'merge' ? { ...value, baseTitle: note.title, baseBody: note.body, source: note } : cleanDraft(note) })); setStatus('');
        } finally { pendingRef.current = false; setPending(false); }
      } });
  }
  function deleteNote(id: string) {
    const note = bookRef.current.notes.find(note => note.id === id); if (!note || note.deletedAt) return;
    const revision = bookRef.current.revision;
    const subtree = noteSubtree(bookRef.current.notes, id);
    const branchDrafts = new Map([...subtree].map(child => [child, draftsRef.current[child]]));
    const dirtyInBranch = [...subtree].some(child => draftsRef.current[child] && isDirty(draftsRef.current[child]));
    confirm({ title: '删除笔记', label: '永久删除', danger: true,
      message: `永久删除「${note.title}」${subtree.size > 1 ? `及其 ${subtree.size - 1} 个后代笔记` : ''}？此操作无法撤销。${dirtyInBranch ? '其中未保存的修改也会放弃。' : ''}`,
      apply: async () => {
        if (bookRef.current.revision !== revision || [...subtree].some(child => draftsRef.current[child] !== branchDrafts.get(child))) { setError('笔记或编辑内容已变化，请核对删除范围后重新确认。'); return; }
        if (!await mutate({ operation: 'delete', id })) return;
        setCanvas(current => ({ ...current, positions: Object.fromEntries(Object.entries(current.positions).filter(([key]) => !subtree.has(key))), collapsed: current.collapsed.filter(key => !subtree.has(foldOwner(key))) }));
        setDrafts(current => Object.fromEntries(Object.entries(current).filter(([key, value]) => !subtree.has(key) || value !== branchDrafts.get(key))));
        if (openedId && subtree.has(openedId) && draftsRef.current[openedId] !== branchDrafts.get(openedId)) setError('删除期间输入了新内容，可以在关闭编辑器前复制。');
        if (openedId && subtree.has(openedId) && draftsRef.current[openedId] === branchDrafts.get(openedId)) setOpenedId(null);
        if (selectedId && subtree.has(selectedId)) setSelectedId(note.parentId);
        requestAnimationFrame(() => { if (activeRef.current && !confirmationRef.current) (workspace.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${note.parentId}"]`) ?? workspace.current?.querySelector<HTMLElement>('[aria-label=搜索笔记]'))?.focus({ preventScroll: true }); });
      } });
  }
  async function move(id: string, parentId: string | null, beforeId?: string | null) {
    const reply = await mutate({ operation: 'move', id, parentId, beforeId });
    if (reply && parentId) setCanvas(current => ({ ...current, collapsed: expandNote(current.collapsed, parentId) }));
  }
  const actions = useRef({ add, fold }); actions.current = { add, fold };
  useEffect(() => {
    const byId = new Map(visibleNotes.map(note => [note.id, note]));
    setNodes(previous => { const moving = new Map(previous.map(item => [item.id, item])); return map.map(topic => {
      const parent = map.find(item => item.id === topic.parentId), side = parent ? topicCenterX(topic, canvas.positions) < topicCenterX(parent, canvas.positions) ? 'left' : 'right' : topic.side;
      return { ...moving.get(topic.id), id: topic.id, type: 'note', position: drag.current && moving.get(topic.id)?.position || canvas.positions[topic.id] || topic.position, initialWidth: topic.width, initialHeight: topic.height, selected: topic.id === selectedId, hidden: rootFolds.hidden.has(topic.id),
      ariaLabel: `笔记 ${byId.get(topic.id)!.title}`, data: { note: byId.get(topic.id)!, topic: { ...topic, side }, collapsed: canvas.collapsed.includes(topic.id), folds: topic.id === canvasId ? rootFolds.info : undefined, guide: guide?.parentId === topic.id || guide?.childId === topic.id, disabled: pending,
        add: (id: string, side: Side) => void actions.current.add(id, undefined, side), fold: (id: string, side?: Side) => actions.current.fold(id, side) } }; }); });
  }, [map, canvas.positions, canvas.collapsed, canvasId, rootFolds, selectedId, guide, pending, setNodes]);
  const edges: Edge[] = useMemo(() => {
    const byId = new Map(nodes.map(item => [item.id, item]));
    const centerX = (node: NoteNode) => node.position.x + (node.measured?.width ?? node.width ?? node.initialWidth ?? 160) / 2;
    const hierarchy: Edge[] = map.filter(item => item.parentId && byId.has(item.parentId) && byId.has(item.id)).map(item => {
      const side = centerX(byId.get(item.id)!) < centerX(byId.get(item.parentId!)!) ? 'left' : 'right';
      return { id: `tree:${item.id}`, source: item.parentId!, target: item.id, hidden: !!byId.get(item.id)?.hidden || !!byId.get(item.parentId!)?.hidden, sourceHandle: `${side}-out`, targetHandle: `${side === 'left' ? 'right' : 'left'}-in`, type: 'default', style: { stroke: item.color, strokeWidth: item.kind === 'main' ? 2 : 1.5 }, selectable: false };
    });
    for (const note of visibleNotes) for (const target of note.relatedIds) if (note.id < target && byId.has(note.id) && byId.has(target)) hierarchy.push({ id: `related:${note.id}:${target}`, source: note.id, target, hidden: !!byId.get(note.id)?.hidden || !!byId.get(target)?.hidden, sourceHandle: 'right-out', targetHandle: 'left-in', type: 'default', className: 'note-association-edge', style: { stroke: '#a8aca8', strokeDasharray: '5 5', opacity: selectedId === note.id || selectedId === target ? 1 : .45 }, selectable: false });
    if (guide && byId.has(guide.parentId) && byId.has(guide.childId)) hierarchy.push({ id: `reparent-guide:${guide.parentId}:${guide.childId}`, source: guide.parentId, target: guide.childId, sourceHandle: `${guide.side}-out`, targetHandle: `${guide.side === 'left' ? 'right' : 'left'}-in`, type: 'default', className: 'note-reparent-guide', animated: true, style: { stroke: '#ea580c', strokeWidth: 3, strokeDasharray: '6 4' }, zIndex: 1, selectable: false });
    return hierarchy;
  }, [map, nodes, book.notes, selectedId, guide]);
  function dragStart(node: NoteNode) {
    if (pendingRef.current || openedId || !activeRef.current) return;
    const complete = layoutNotes(visibleNotes, new Set(), flow?.getNodes() ?? nodes), natural = new Map(complete.map(item => [item.id, item.position]));
    const positions = new Map(Object.entries(canvasRef.current.positions).map(([id, position]) => [id, { ...position }]));
    for (const item of flow?.getNodes() ?? nodes) positions.set(item.id, { ...item.position });
    for (const item of complete) {
      if (positions.has(item.id)) continue;
      const parent = item.parentId ? positions.get(item.parentId) : undefined, originalParent = item.parentId ? natural.get(item.parentId) : undefined;
      positions.set(item.id, { x: item.position.x + (parent && originalParent ? parent.x - originalParent.x : 0), y: item.position.y + (parent && originalParent ? parent.y - originalParent.y : 0) });
    }
    drag.current = { id: node.id, start: { ...positions.get(node.id)! }, positions, ids: noteSubtree(visibleNotes, node.id) };
    guideRef.current = null; setGuide(null); setSelectedId(node.id);
  }
  function dragMove(node: NoteNode) {
    const origin = drag.current; if (!origin || origin.id !== node.id) return;
    const delta = { x: node.position.x - origin.start.x, y: node.position.y - origin.start.y };
    setNodes(current => current.map(item => origin.ids.has(item.id) && item.id !== node.id ? { ...item, position: { x: origin.positions.get(item.id)!.x + delta.x, y: origin.positions.get(item.id)!.y + delta.y } } : item));
    const next = noteMoveTarget(bookRef.current.notes, node, flow?.getNodes() ?? nodes, flow?.getZoom() ?? 1);
    guideRef.current = next;
    setGuide(current => current?.parentId === next?.parentId && current?.childId === next?.childId && current?.side === next?.side ? current : next);
  }
  function keepDragPosition(node: NoteNode) {
    const origin = drag.current; if (!origin || origin.id !== node.id) return;
    const delta = { x: node.position.x - origin.start.x, y: node.position.y - origin.start.y };
    const positions = Object.fromEntries([...origin.positions].map(([id, point]) => [id, origin.ids.has(id) ? { x: point.x + delta.x, y: point.y + delta.y } : point]));
    setCanvas(current => ({ ...current, positions: { ...current.positions, ...positions } }));
  }
  function cancelDrag() {
    const origin = drag.current;
    if (origin) { const node = flow?.getNode(origin.id); if (node) keepDragPosition(node); }
    drag.current = null; guideRef.current = null; setGuide(null);
    // End D3's window gesture and auto-pan after clearing the business drag callback.
    if (origin) window.dispatchEvent(new MouseEvent('mouseup', { view: window, button: 0, buttons: 0, cancelable: true }));
  }
  async function dragStop(node: NoteNode) {
    const origin = drag.current; if (!origin || origin.id !== node.id) return;
    const target = noteMoveTarget(bookRef.current.notes, node, flow?.getNodes() ?? nodes, flow?.getZoom() ?? 1);
    keepDragPosition(node); drag.current = null; guideRef.current = null; setGuide(null);
    if (target && activeRef.current && !pendingRef.current) await move(node.id, target.parentId);
  }
  function drawerPointerDown(event: React.PointerEvent) {
    drawerPress.current = null;
    if (!opened || confirmationRef.current || menu || !event.isPrimary || event.button !== 0
      || (event.target as Element).closest(drawerCloseExclusions)) return;
    drawerPress.current = { id: opened.id, pointerId: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp };
  }
  function drawerPointerUp(event: React.PointerEvent) {
    const press = drawerPress.current; drawerPress.current = null;
    if (!press || press.id !== opened?.id || !activeRef.current || confirmationRef.current || menu
      || event.pointerId !== press.pointerId || event.button !== 0 || event.timeStamp < press.at || event.timeStamp - press.at > 250
      || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6
      || (event.target as Element).closest(drawerCloseExclusions)) return;
    void returnToMap();
  }
  function keyboard(event: React.KeyboardEvent) {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (confirmationRef.current) { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') event.preventDefault(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && opened) { event.preventDefault(); autosave.retry(); return; }
    if (pendingRef.current) return;
    const target = event.target as HTMLElement;
    const nodeElement = target.closest<HTMLElement>('.react-flow__node');
    if (nodeElement && (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); event.stopPropagation(); const rect = nodeElement.getBoundingClientRect();
      showMenu(nodeElement.dataset.id!, rect.left, rect.bottom, nodeElement, true); return;
    }
    if (target.closest('input,textarea,select,button,[contenteditable=true]') || !target.closest('.react-flow') || openedId) return;
    const focusedId = target.closest('.react-flow__node')?.getAttribute('data-id');
    const current = visibleNotes.find(note => note.id === (focusedId ?? selectedId));
    if (event.key === ' ' && current) { event.preventDefault(); setSelectedId(current.id); }
    else if (event.key === 'Escape' && current) { event.preventDefault(); setSelectedId(null); }
    else if (event.key === 'Tab' && current && selectedId === current.id && !event.shiftKey) { event.preventDefault(); void add(current.id); }
    else if (event.key === 'Enter' && current) { event.preventDefault(); event.ctrlKey ? open(current.id) : void add(current.parentId, undefined, nodes.find(node => node.id === current.id)?.data.topic.side); }
    else if (event.key === 'F2' && current) { event.preventDefault(); open(current.id, true); }
    else if (event.key === 'Delete' && current) { event.preventDefault(); void deleteNote(current.id); }
  }

  return <main ref={workspace} className={`notes-workspace${opened ? ' has-document' : ''}`} aria-label="笔记工作区" onKeyDown={keyboard}
    onPointerDownCapture={drawerPointerDown} onPointerUpCapture={drawerPointerUp} onPointerCancelCapture={() => { drawerPress.current = null; }}>
    {active && sidebar && createPortal(<><header className="notes-sidebar-heading"><h2>笔记</h2><button type="button" className="icon-button" aria-label="新建笔记" title="新建笔记" disabled={!loaded || pending || !!confirmation} onClick={() => void add(null)}><Icon name="plus" size={16} /></button></header><ul className="workspace-list sidebar-note-list" aria-label="笔记列表">{roots.map(note => <li key={note.id}><button type="button" className={note.id === canvasId ? 'active' : ''} aria-current={note.id === canvasId ? 'page' : undefined} disabled={pending || !!confirmation} onClick={() => selectCanvas(note.id)} onContextMenu={event => { event.preventDefault(); showMenu(note.id, event.clientX, event.clientY, event.currentTarget); }} onKeyDown={event => { if (event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10') { event.preventDefault(); const rect = event.currentTarget.getBoundingClientRect(); showMenu(note.id, rect.left, rect.bottom, event.currentTarget, true); } }}><span aria-hidden="true">▤</span><span className="sidebar-project-name">{drafts[note.id]?.title.trim() || note.title}</span></button></li>)}</ul>{loaded && !roots.length && <p className="sidebar-empty">暂无笔记</p>}</>, sidebar)}
    <header className="notes-toolbar"><div className="notes-search"><input aria-label="搜索笔记" placeholder="搜索笔记" value={search} onChange={event => setSearch(event.target.value)} />{search && <button type="button" className="icon-button" aria-label="清除笔记搜索" onClick={() => setSearch('')}>×</button>}</div>{unsaved && <span className="draft-indicator">有未保存修改</span>}</header>
    {error && <div className="notes-error" role="alert">{error}{failedCreation && <button type="button" className="text-button" disabled={pending} onClick={() => void add(failedCreation.parentId, failedCreation.beforeId, failedCreation.side, failedCreation.id)}>重试创建</button>}{autosave.failed && <button type="button" className="text-button" onClick={() => autosave.retry()}>重试</button>}<button type="button" className="text-button" onClick={() => { setError(''); setFailedCreation(undefined); }}>关闭</button></div>}
    {!loaded ? <p className="notes-loading" role="status">正在读取笔记…</p> : <div ref={bodyRef} className="notes-body">
      <section className="notes-map-pane" aria-label="笔记脑图" onContextMenu={event => event.preventDefault()}>
          <ReactFlow<NoteNode> key={canvasId} nodes={nodes} edges={edges} nodeTypes={nodeTypes} onInit={setFlow} onNodesChange={onNodesChange} onMoveStart={() => setMenu(null)} onMoveEnd={(_, viewport) => { if (canvasIdRef.current === canvasId) setCanvas(current => ({ ...current, viewport })); }} onNodeClick={(_, node) => { if (pending) return; openedId ? open(node.id) : setSelectedId(node.id); }} onNodeDoubleClick={(_, node) => open(node.id)} onNodeContextMenu={(event, node) => { event.preventDefault(); event.stopPropagation(); showMenu(node.id, event.clientX, event.clientY, (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node')!); }} onNodeDragStart={(_, node) => dragStart(node)} onNodeDrag={(_, node) => dragMove(node)} onNodeDragStop={(_, node) => void dragStop(node)} onConnect={connection => { if (connection.source && connection.target) void mutate({ operation: 'associate', id: connection.source, targetId: connection.target, linked: true }); }} nodesDraggable={!pending && !openedId} nodesConnectable={!pending && !openedId} elementsSelectable={false} multiSelectionKeyCode={null} deleteKeyCode={null} nodeDragThreshold={6} nodeClickDistance={6} zoomOnDoubleClick={false} minZoom={minNoteZoom} maxZoom={maxNoteZoom} defaultViewport={canvas.viewport} proOptions={{ hideAttribution: true }} />
          {!visibleNotes.length && <div className="notes-empty"><h1>把想法连成自己的笔记</h1><p>从一份笔记开始，在脑图中展开、组织和连接内容。</p><button type="button" className="button primary" disabled={pending} onClick={() => void add(null)}>新建第一份笔记</button></div>}
          {search.trim() && <div className="notes-search-results" role="region" aria-label="笔记搜索结果"><strong>{matched.length} 个结果</strong>{matched.length ? matched.map(note => <button type="button" key={note.id} onClick={() => { reveal(note.id); open(note.id); }}><span>{note.title}</span><small>{note.body.replace(/[#*_`\[\]]/g, '').slice(0, 80)}</small></button>) : <p>没有匹配的笔记</p>}</div>}
          <div className="notes-map-actions"><button type="button" className="text-button" disabled={pending || !visibleNotes.length} onClick={() => { setCanvas(current => ({ ...current, positions: {} })); requestAnimationFrame(() => void flow?.fitView({ padding: .15, maxZoom: 1 })); }}>整理脑图</button><button type="button" className="text-button" onClick={() => setCanvas(current => ({ ...current, collapsed: [] }))}>展开全部</button></div>
      </section>
      {opened && draft && <section className="notes-document-pane" aria-label="笔记内容" style={{ width: drawerWidth }}>
        <DocumentSplitHandle label="调整笔记抽屉宽度" width={drawerWidth} min={minDrawerWidth} max={maxDrawerWidth} reverse onResize={width => setCanvas(current => ({ ...current, drawerWidth: Math.round(Math.max(minDrawerWidth, Math.min(maxDrawerWidth, width))) }))} />
        <div className="notes-document-toolbar"><button type="button" className="text-button" disabled={pending} onClick={() => void returnToMap()}>← 脑图</button><span role="status">{importingMedia.current.has(opened.id) ? '正在插入媒体…' : autosave.savingId === opened.id ? '保存中…' : missingSource ? '笔记已删除，可复制当前输入' : !draft.title.trim() ? '请填写标题' : isDirty(draft) ? '未保存' : status}</span>{!missingSource && <button type="button" className="text-button" disabled={pending || conflicted} onClick={() => void toggleMode()}>{isEditing ? '阅读' : '编辑'}</button>}</div>
        {conflicted && <div className="notes-conflict" role="alert"><strong>笔记已有其他修改，当前修改尚未保存。</strong><details><summary>查看最新内容</summary><h3>{opened.title}</h3><pre>{opened.body}</pre></details><button type="button" className="text-button" onClick={() => confirmDraft('load')}>载入最新内容</button><button type="button" className="text-button" onClick={() => confirmDraft('merge')}>已合并，继续编辑</button></div>}
        <div className="notes-document-scroll" ref={documentScroll} onScroll={event => {
          if (active && !restoringNoteScroll.current) noteScrollPosition.current = { id: opened.id, top: event.currentTarget.scrollTop };
        }}><DocumentEditorPane identity={`note:${opened.id}`} title={draft.title} content={draft.body} editing={isEditing} disabled={pending && !savingNote.current} onTitleChange={title => updateDraft(opened.id, { title })} onContentChange={body => updateDraft(opened.id, { body })} titleLabel="笔记标题" bodyLabel="笔记正文" headingPrefix={`note-${opened.id}`} onComplete={async query => allNotes.filter(note => note.id !== opened.id && note.title.toLocaleLowerCase().includes(query.toLocaleLowerCase())).slice(0, 20).map(note => ({ label: note.title, apply: `[${note.title.replace(/[\\[\]]/g, '\\$&')}](mixcat-note://${note.id}) ` }))} onOpenLink={href => { const match = /^mixcat-note:\/\/([A-Za-z0-9_-]+)\/?$/.exec(href); if (match) open(match[1]); else if (/^https?:\/\//i.test(href)) void window.mixcat?.openExternal?.(href).catch(caught => setError(String(caught))); else setError('这个链接目前无法打开。'); }} resolveResource={media.resolveResource} onPasteImage={files => importNoteMedia(opened, () => media.importImages(files))} onInsertMedia={(files, address) => importNoteMedia(opened, () => media.importMedia(files, address))} />
          {isDirty(draft) && <button type="button" className="text-button" disabled={pending} onClick={() => confirmDraft('discard')}>放弃修改</button>}
        </div>
      </section>}
    </div>}
    {menu && createPortal(
      <div ref={menuRef} className="canvas-context-menu notes-context-menu action-menu" role="menu" aria-label="笔记操作">
        <button type="button" role="menuitem" disabled={pending} onClick={() => { const id = menu.id; setMenu(null); void add(id); }}><Icon name="plus" size={16} />新建笔记</button>
        <button type="button" role="menuitem" className="danger-button" disabled={pending} onClick={() => { const id = menu.id; setMenu(null); menuTrigger.current?.focus({ preventScroll: true }); void deleteNote(id); }}><Icon name="close" size={16} />删除</button>
      </div>,
      document.body
    )}
    {active && confirmation && <Dialog title={confirmation.title} descriptionId={confirmationDescription} initialFocus={cancelButton} onClose={() => finishConfirmation()}><div className="form-stack"><p id={confirmationDescription} className="notes-confirmation-copy">{confirmation.message}</p><div className="modal-actions"><button ref={cancelButton} type="button" className="button secondary" onClick={() => finishConfirmation()}>取消</button><button type="button" className={`button primary${confirmation.danger ? ' danger-button' : ''}`} onClick={() => finishConfirmation(true)}>{confirmation.label}</button></div></div></Dialog>}
  </main>;
}
