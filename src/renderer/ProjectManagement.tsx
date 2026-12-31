import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type Ref } from 'react';
import {
  documentDeleteCleanupMessage,
  issueTypeOf,
  type ItemDetail,
  type ItemMutation,
  type ItemSummary,
  type ProjectItem,
} from '../shared/project-items';
import type { CommandReceipt, ProjectSnapshot } from '../shared/types';
import { useDocumentAutosave } from './document-autosave';
import { createDocumentMedia } from './document-media';
import { DocumentDetailPane, DocumentOutlineSidebar, type DocumentSaveFailure } from './DocumentDetailPane';
import { DocumentSplitHandle, useDocumentSplit } from './DocumentSplit';
import { DocumentTree, documentFolders } from './DocumentTree';
import { commandMessage, type Execute } from './execute-command';
import {
  draftOf,
  hasDraftChanges,
  IssueDetailPanel,
  issueFieldsChanged,
  issueFilterStatuses,
  issueOwnerLabel,
  IssueSelect,
  isNewIssueId,
  newIssueFields,
  unassignedOwner,
  type ItemDraft,
} from './IssueDetailPanel';
import { compareIssuesWithSort, IssueTreeTable, type IssueSort, type IssueSortField, type ItemTableRow } from './IssueTreeTable';
import { itemKinds, itemStatuses, type OpenProjectReference } from './ProjectMarkdown';
import { ReadingStatus } from './ReadingFeedback';
import { RemovableTag } from './RemovableTag';
import { SearchField } from './SearchField';

export {
  confirmProjectNavigation,
  ProjectWorkspace,
  type ProjectWorkspaceHandle,
  type ProjectWorkspaceProps,
  type WorkbenchRequest,
} from './ProjectWorkspace';

export interface IssueEditorHandle { leave(): boolean; busy(): boolean; }

export function ProjectManagement({
  ref,
  searchActive = true,
  navigation = 0,
  snapshot,
  kind,
  items,
  selectedId,
  loading,
  documentWarnings = [],
  execute,
  onSelect,
  reload,
  onDirty,
  onOpen,
  onLocate,
  onEnterIssueSession,
  commentFocus,
  takeOpenedReference,
  mediaPending = false,
  onPendingMediaChange,
}: {
  ref?: Ref<IssueEditorHandle>;
  searchActive?: boolean;
  navigation?: number;
  snapshot: ProjectSnapshot;
  kind: 'issue' | 'document';
  items: ItemSummary[];
  selectedId: string | null;
  loading: boolean;
  execute: Execute;
  documentWarnings?: string[];
  onSelect(id: string): void;
  reload(): Promise<void>;
  onDirty(dirty: boolean): void;
  onOpen: OpenProjectReference;
  onLocate(taskId: string | undefined, messageId?: string, sessionId?: string): void;
  commentFocus?: { itemId: string; commentId: string; token: string };
  takeOpenedReference?(id: string): ItemDetail | undefined;
  mediaPending?: boolean;
  onPendingMediaChange?(pending: boolean): void;
  onEnterIssueSession?(issueId: string): void;
}) {
  const projectId = snapshot.project.id;
  const [drafts, setDrafts] = useState<Record<string, ItemDraft>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [detail, setDetail] = useState<ItemDetail | null>(null), [error, setError] = useState(''), [pending, setPending] = useState(false);
  const [documentCreationFeedback, setDocumentCreationFeedback] = useState('');
  const [documentReadFailure, setDocumentReadFailure] = useState<{ id: string; message: string }>();
  const [documentSaveFailures, setDocumentSaveFailures] = useState<Record<string, DocumentSaveFailure>>({});
  const [search, setSearch] = useState(''), [collapsed, setCollapsed] = useState(new Set<string>());
  const [matches, setMatches] = useState<{ key: string; items: ItemSummary[] } | null>(null);
  const [searchFailure, setSearchFailure] = useState<{ key: string; reason: string } | null>(null);
  const [searchRetry, setSearchRetry] = useState(0);
  const [statusFilter, setStatusFilter] = useState('');
  const [ownerFilter, setOwnerFilter] = useState('');
  const [issueSort, setIssueSort] = useState<IssueSort | null>(null);
  const [draggingTodo, setDraggingTodo] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'inside' | 'after' } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [documentMode, setDocumentMode] = useState<'active' | 'archived'>('active'), [sidebar, setSidebar] = useState(true);
  const [editingDocuments, setEditingDocuments] = useState(new Set<string>());
  const [folderRequest, setFolderRequest] = useState<{ path: string | null }>();
  const [contentInset, setContentInset] = useState(0);
  const split = useDocumentSplit(kind === 'document', sidebar);
  const executor = useRef(execute); executor.current = execute;
  const draftsRef = useRef(drafts); draftsRef.current = drafts;
  const pendingRef = useRef(false), pendingIssue = useRef(false), savingDocument = useRef(false);
  const listRef = useRef<HTMLElement>(null), detailRef = useRef<HTMLElement>(null), documentToolbarRef = useRef<HTMLDivElement>(null);
  const newIssueButton = useRef<HTMLButtonElement>(null);
  const filterSearchRef = useRef<HTMLInputElement>(null);
  const statusFilterRef = useRef<HTMLSelectElement>(null), ownerFilterRef = useRef<HTMLSelectElement>(null);
  const requestEpoch = useRef(0), selectionRef = useRef(selectedId); selectionRef.current = selectedId;
  const saveRequests = useRef(new Map<string, { fingerprint: string; id: string; input: Omit<ItemMutation, 'request_id'> }>());
  const editorNavigation = useRef({ key: `${kind}:${selectedId}`, revision: 0 });
  if (editorNavigation.current.key !== `${kind}:${selectedId}`) editorNavigation.current = { key: `${kind}:${selectedId}`, revision: editorNavigation.current.revision + 1 };
  const pendingMediaRef = useRef(mediaPending); pendingMediaRef.current = mediaPending;
  const consumedComment = useRef<string | undefined>(undefined);
  const draft = selectedId ? drafts[selectedId] : undefined, item = draft?.item;
  const documentItem = item?.kind === 'document' ? item : undefined;
  const readFailure = documentReadFailure?.id === selectedId ? documentReadFailure : undefined;
  const media = useMemo(() => createDocumentMedia({ kind: 'project', projectId, path: item?.path || draft?.path || 'docs/document.md' }), [projectId, item?.path, draft?.path]);
  const dirty = Object.values(drafts).some(d => hasDraftChanges(d) || !!d.reason.trim()) || Object.values(comments).some(text => !!text.trim());
  const autosave = useDocumentAutosave(Object.values(drafts).filter(value => value.item.kind === 'document' && !value.item.archived && !value.item.deletedAt && value.item.id !== documentReadFailure?.id && value.dirty && value.item.title.trim()
    && !(detail?.item.id === value.item.id && (detail.item.revision !== value.item.revision || detail.hash !== value.hash)))
    .map(value => ({ id: value.item.id, fingerprint: JSON.stringify([value.item.title, value.item.body, value.item.revision, value.hash, value.path]) })), pending, async id => !!await persistDocument(id));

  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useLayoutEffect(() => {
    const pane = detailRef.current, toolbar = documentToolbarRef.current;
    if (kind !== 'document' || !pane || !toolbar) return;
    const syncHeight = () => pane.style.setProperty('--document-toolbar-height', `${toolbar.getBoundingClientRect().height}px`);
    const resize = new ResizeObserver(syncHeight);
    resize.observe(toolbar);
    syncHeight();
    return () => resize.disconnect();
  }, [kind]);
  useEffect(() => {
    if (kind !== 'issue' || !selectedId || commentFocus) return;
    const target = isNewIssueId(selectedId) ? detailRef.current?.querySelector<HTMLInputElement>('input[aria-label="工作项标题"]') : detailRef.current;
    target?.focus({ preventScroll: true });
  }, [kind, selectedId, commentFocus]);
  useEffect(() => { if (!commentFocus) detailRef.current?.scrollTo({ top: 0 }); }, [selectedId, kind, commentFocus]);
  useEffect(() => {
    if (!commentFocus || detail?.item.id !== commentFocus.itemId || consumedComment.current === commentFocus.token) return;
    const element = document.getElementById(`comment-${commentFocus.commentId}`); if (!element) return;
    element.scrollIntoView({ block: 'center' }); element.focus({ preventScroll: true }); consumedComment.current = commentFocus.token;
  }, [commentFocus, detail]);
  useEffect(() => { setSearch(''); setMatches(null); setSearchFailure(null); setDeleteTarget(null); setDraggingTodo(null); setDropTarget(null); setFolderRequest(undefined); }, [kind]);

  const loadDetail = useCallback(async (id: string) => {
    const generation = ++requestEpoch.current;
    if (isNewIssueId(id)) { setDetail(null); return; }
    const actionId = crypto.randomUUID();
    setDocumentReadFailure(current => current?.id === id ? undefined : current);
    let reason = '';
    const loaded = takeOpenedReference?.(id) ?? (await executor.current({ type: 'get_project_item', projectId, itemId: id, commentId: commentFocus?.itemId === id ? commentFocus.commentId : undefined },
      actionId, kind === 'document' ? { handleFailure: 'caller' } : undefined).catch((caught: unknown) => {
        reason = caught instanceof Error ? caught.message : String(caught);
        return null;
      }))?.projectItem;
    if (generation !== requestEpoch.current || selectionRef.current !== id) return;
    if (!loaded) {
      if (kind !== 'document') { setError('工作项读取失败，请重新打开后重试。'); return; }
      const receipt = await window.mixcat?.inspect?.(actionId).catch(() => undefined);
      if (generation === requestEpoch.current && selectionRef.current === id) setDocumentReadFailure({
        id, message: (receipt?.id === actionId && receipt.error) || reason || '读取文档失败。',
      });
      return;
    }
    setDetail(loaded); setError('');
    if (loaded.item.kind === 'document' && loaded.error) setDocumentReadFailure({ id, message: loaded.error });
    setDrafts(current => !loaded.item.deletedAt && current[id] && (loaded.error || hasDraftChanges(current[id])) ? current
      : { ...current, [id]: { ...draftOf(loaded), reason: loaded.item.deletedAt ? '' : current[id]?.reason ?? '' } });
    if (loaded.item.kind === 'document') setDocumentMode(loaded.item.archived && !loaded.item.deletedAt ? 'archived' : 'active');
  }, [projectId, commentFocus, kind, takeOpenedReference]);

  useEffect(() => setDeleteTarget(current => current === selectedId ? current : null), [selectedId]);
  useEffect(() => { if (selectedId) void loadDetail(selectedId); else setDetail(null); return () => { requestEpoch.current++; }; }, [selectedId, loadDetail, snapshot.managementRevision, navigation]);

  const searchText = search.trim();
  const searchArchived = kind === 'document' && documentMode === 'archived';
  const searchKey = JSON.stringify([projectId, kind, searchArchived, searchText]);
  useEffect(() => {
    if (!searchActive || !searchText) {
      setMatches(null);
      setSearchFailure(null);
      return;
    }
    let cancelled = false;
    async function findItems() {
      const found: ItemSummary[] = [];
      let cursor: string | undefined;
      try {
        do {
          const result = await executor.current({ type: 'search_project_items', projectId, query: { kind, archived: searchArchived, text: searchText, limit: 200, cursor } }, undefined, { handleFailure: 'caller' });
          if (cancelled) return;
          if (!result?.projectItems) throw new Error('未收到搜索结果。');
          found.push(...result.projectItems.items);
          cursor = result.projectItems.nextCursor ?? undefined;
        } while (cursor);
        setSearchFailure(null);
        setMatches({ key: searchKey, items: found });
      } catch (err) {
        if (!cancelled) setSearchFailure({ key: searchKey, reason: commandMessage(err) });
      }
    }
    const timer = setTimeout(() => { void findItems(); }, 180);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [searchActive, searchArchived, searchKey, searchText, kind, projectId, snapshot.managementRevision, items, searchRetry]);

  function clearIssueSearch() {
    setSearch('');
    filterSearchRef.current?.focus({ preventScroll: true });
  }
  function edit(change: Partial<ProjectItem>) {
    if (!selectedId) return;
    setDrafts(current => {
      const currentDraft = current[selectedId];
      if (!currentDraft) return current;
      const nextItem = { ...currentDraft.item, ...change };
      const saved = detail?.item.id === selectedId && detail.item.revision === nextItem.revision ? detail.item : null;
      const baseline = isNewIssueId(selectedId) ? newIssueFields : saved;
      return { ...current, [selectedId]: { ...currentDraft, item: nextItem, dirty: kind !== 'issue' || !baseline || issueFieldsChanged(nextItem, baseline) } };
    });
  }
  const issueBusy = () => pendingIssue.current;
  function leaveIssueEditor() {
    const id = selectedId;
    if (kind !== 'issue' || !id) return true;
    if (issueBusy() || mediaPending) return false;
    if ((hasDraftChanges(draft) || draft?.reason.trim() || comments[id]?.trim()) && !window.confirm('放弃当前 Issue 的未保存内容？')) return false;
    requestEpoch.current++;
    setDrafts(current => {
      if (!(id in current)) return current;
      const next = { ...current };
      if (!isNewIssueId(id) && detail?.item.id === id) next[id] = draftOf(detail);
      else delete next[id];
      return next;
    });
    setComments(current => { const next = { ...current }; delete next[id]; return next; });
    if (isNewIssueId(id)) saveRequests.current.delete(id);
    setError('');
    return true;
  }
  useImperativeHandle(ref, () => ({ leave: leaveIssueEditor, busy: issueBusy }));
  function openIssue(id: string) {
    if (id !== selectedId && !leaveIssueEditor()) return false;
    onSelect(id);
    return true;
  }
  function closeDetail() {
    if (!leaveIssueEditor()) return;
    const creating = isNewIssueId(selectedId ?? '');
    const returnId = creating ? item?.parentId : selectedId;
    onSelect('');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const row = returnId ? listRef.current?.querySelector<HTMLButtonElement>(`[data-item-id="${CSS.escape(returnId)}"]`) : null;
        (row ?? (creating ? newIssueButton.current : filterSearchRef.current))?.focus();
      });
    }
  }
  function showDocuments() { setDocumentMode('active'); setMatches(null); onSelect(''); }
  function revealFolder(path: string | null) { setSearch(''); setMatches(null); setFolderRequest({ path }); }
  function create(parentId: string | null = null) {
    if (!leaveIssueEditor()) return;
    const id = `new-issue:${crypto.randomUUID()}`, date = new Date().toISOString();
    const next: ProjectItem = { ...newIssueFields, id, kind: 'issue', number: 0, parentId, position: 0, path: null, archived: false, revision: 0, createdAt: date, updatedAt: date, comments: [] };
    setDrafts(current => ({ ...current, [id]: { item: next, hash: null, dirty: false, reason: '', path: '' } }));
    onSelect(id);
  }
  async function createDocument() {
    if (pendingRef.current || pendingMediaRef.current) return;
    const navRev = editorNavigation.current.revision, key = 'create-document';
    const saved = await mutate({ operation: 'create', kind: 'document', nameFromTitle: true, body: '' }, key);
    if (!saved) return;
    saveRequests.current.delete(key);
    if (navRev !== editorNavigation.current.revision) return;
    const id = saved.item.id;
    setSearch(''); setMatches(null); setDocumentMode('active'); setDetail(saved);
    setEditingDocuments(current => new Set(current).add(id));
    onSelect(id);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (selectionRef.current !== id) return;
        const title = detailRef.current?.querySelector<HTMLTextAreaElement>('.document-editing .document-title');
        title?.focus({ preventScroll: true }); title?.select();
      });
    }
  }
  function requestDocumentDeletion(id: string) {
    if (pendingRef.current || pendingMediaRef.current) return;
    if (hasDraftChanges(draftsRef.current[id])) { setError('请先保存或放弃此文档的更改，再删除。'); return; }
    setError(''); setDeleteError('');
    if (selectionRef.current !== id) onSelect(id);
    setDeleteTarget(id);
  }
  function clearDocumentSaveFailure(id: string) {
    setDocumentSaveFailures(current => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }
  function locateDocumentEditor(id: string) {
    const editor = detailRef.current?.querySelector<HTMLElement>('.document-editing .cm-content[contenteditable=true]');
    editor?.focus();
    const locationError = editor && document.activeElement === editor ? undefined : '暂时无法定位到编辑位置，请在编辑器可用后重试。';
    setDocumentSaveFailures(current => {
      const failure = current[id];
      if (!failure || failure.locationError === locationError) return current;
      return { ...current, [id]: { ...failure, locationError } };
    });
  }
  async function mutate(input: Omit<ItemMutation, 'request_id'>, key = selectedId ?? input.id ?? 'action') {
    if (pendingRef.current) return null;
    const documentSave = savingDocument.current;
    const documentCreation = input.operation === 'create' && input.kind === 'document';
    const handleDocumentFailure = documentSave || documentCreation;
    const documentMutation = documentSave || input.kind === 'document' || draftsRef.current[key]?.item.kind === 'document';
    if (drafts[key]?.reason.trim() && input.reason === undefined) input = { ...input, reason: drafts[key].reason };
    const fingerprint = JSON.stringify(input), previous = saveRequests.current.get(key), request = previous?.fingerprint === fingerprint ? previous : { fingerprint, id: crypto.randomUUID(), input };
    const actionId = documentMutation ? crypto.randomUUID() : request.id;
    input = request.input;
    const failure = input.operation === 'delete' ? '文档删除未完成，请核对最新版本后重试。'
      : '保存未完成，输入仍在当前窗口。请核对最新内容或重试。';
    const setFailure = input.operation === 'delete' ? setDeleteError : setError;
    if (!handleDocumentFailure) { setFailure(''); setError(''); }
    saveRequests.current.set(key, request); requestEpoch.current++; pendingRef.current = true; pendingIssue.current = !documentMutation; setPending(true);
    const inspect = async () => {
      const receipt = await window.mixcat?.inspect?.(actionId).catch(() => null);
      if (receipt?.id !== actionId) return null;
      if (!documentMutation && (receipt?.status === 'failed' || receipt?.status === 'cancelled')) saveRequests.current.delete(key);
      return receipt;
    };
    const reportFailure = async (message?: string, receiptStatus?: CommandReceipt['status']) => {
      const detailText = typeof message === 'string' ? message.trim() : '';
      const reason = commandMessage(detailText);
      const time = documentSave ? new Date().toISOString() : undefined;
      if (input.operation === 'delete' && detailText.includes(documentDeleteCleanupMessage)) { setDeleteError(documentDeleteCleanupMessage); return; }
      if ((documentSave || input.operation === 'delete') && selectionRef.current === key) await loadDetail(key);
      if (time) {
        setDocumentSaveFailures(current => ({ ...current, [key]: { ...current[key], message: reason || failure, time } }));
        return;
      }
      if (documentCreation) {
        const failed = receiptStatus === 'failed' || receiptStatus === 'cancelled';
        const guidance = failed ? '文档创建失败。请重新点击「新建文档」重试。' : '文档创建结果尚未确认。请重新点击「新建文档」核对并重试。';
        setDocumentCreationFeedback(failed && reason ? `${guidance} ${reason}` : guidance);
        return;
      }
      setFailure(input.operation === 'delete' && detailText ? `文档删除未完成。${detailText}` : (reason || failure));
    };
    try {
      let transportError: string | undefined;
      let result = await execute({ type: 'update_project_item', projectId, input: { ...input, request_id: request.id } }, actionId,
        handleDocumentFailure ? { handleFailure: 'caller' } : undefined).catch((caught: unknown) => {
          if (!handleDocumentFailure) throw caught;
          transportError = caught instanceof Error ? caught.message : String(caught);
          return null;
        });
      if (!result?.projectItem) {
        const receipt = await inspect();
        result = receipt?.status === 'succeeded' ? receipt.result ?? null : null;
        if (!result?.projectItem) { await reportFailure(receipt?.error ?? transportError, receipt?.status); return null; }
      }
      const saved = result.projectItem;
      if (documentCreation) setDocumentCreationFeedback('');
      if (documentSave || input.operation === 'delete' && saved.item.kind === 'document') clearDocumentSaveFailure(key);
      if (input.operation === 'delete') {
        saveRequests.current.delete(key);
        setDrafts(current => { const next = { ...current }; delete next[key]; return next; });
        setEditingDocuments(current => { const next = new Set(current); next.delete(key); return next; });
        if (selectionRef.current === key) { showDocuments(); setDetail(null); }
        await reload(); return saved;
      }
      const pendingPath = input.operation === 'edit' && saved.item.kind === 'document' && drafts[key]?.path !== drafts[key]?.item.path ? drafts[key]?.path : undefined;
      if (saved.item.kind === 'document') {
        if (selectionRef.current === key) setDocumentMode(saved.item.archived && !saved.item.deletedAt ? 'archived' : 'active');
        if (saved.item.archived) setEditingDocuments(current => { const next = new Set(current); next.delete(saved.item.id); return next; });
      }
      setDrafts(current => {
        const latest = current[key], nextDraft = draftOf(saved);
        if (saved.item.kind === 'document' && documentSave && latest) {
          nextDraft.item = { ...saved.item, title: latest.item.title === input.title ? saved.item.title : latest.item.title, body: latest.item.body === input.body ? saved.item.body : latest.item.body };
          nextDraft.dirty = nextDraft.item.title !== saved.item.title || nextDraft.item.body !== saved.item.body;
          nextDraft.path = latest.path !== (latest.item.path ?? '') ? latest.path : saved.item.path ?? '';
        } else if (pendingPath !== undefined) nextDraft.path = pendingPath;
        const next = { ...current, [saved.item.id]: nextDraft }; if (isNewIssueId(key)) delete next[key]; return next;
      });
      if (selectionRef.current === key) { if (saved.item.id !== key || !savingDocument.current) onSelect(saved.item.id); setDetail(saved); }
      await reload(); return saved;
    } catch (caught) { const receipt = await inspect(); await reportFailure(receipt?.error ?? String(caught), receipt?.status); return null; }
    finally { pendingRef.current = false; pendingIssue.current = false; setPending(false); }
  }
  async function persistDocument(id: string): Promise<ItemDetail | null> {
    const value = draftsRef.current[id], document = value?.item;
    if (!value || !document || document.kind !== 'document' || document.archived || document.deletedAt || pendingRef.current || documentReadFailure?.id === id) return null;
    if (!document.title.trim()) { setError('请填写标题。'); return null; }
    if (!value.dirty) return detail?.item.id === id ? detail : null;
    savingDocument.current = true;
    try { return await mutate({ operation: 'edit', id, expected_revision: document.revision, expected_hash: value.hash, nameFromTitle: true, title: document.title, body: document.body }, id); }
    finally { savingDocument.current = false; }
  }
  async function save(event?: FormEvent) {
    event?.preventDefault(); if (!draft || !item || !selectedId || pending || conflicted) return null;
    if (!item.title.trim()) { setError('请填写标题。'); return null; }
    if (item.kind === 'document') return await persistDocument(item.id);
    const base = isNewIssueId(item.id) ? { operation: 'create' as const, kind: item.kind, parentId: item.parentId }
      : { operation: 'edit' as const, id: item.id, expected_revision: item.revision };
    return await mutate({ ...base, title: item.title, body: item.body, acceptance: item.acceptance, ownerId: item.ownerId, priority: item.priority, issueType: issueTypeOf(item), ...(!isNewIssueId(item.id) ? { status: item.status } : {}), ...(draft.reason.trim() ? { reason: draft.reason } : {}) });
  }
  async function move(id: string, parentId: string | null, beforeId: string | null = null) {
    const target = items.find(candidate => candidate.id === id);
    if (!target || hasDraftChanges(drafts[id]) || drafts[id]?.reason.trim()) { setError('请先保存 Issue 的修改，再调整层级或顺序。'); return; }
    const saved = await mutate({ operation: 'move', id, expected_revision: target.revision, parentId, beforeId }, id);
    if (saved) setIssueSort(null);
  }
  async function toggleDocumentMode() {
    if (!item || pending || conflicted || mediaPending) return;
    const navRev = editorNavigation.current.revision;
    let targetId = item.id;
    if (documentEditing && hasDraftChanges(draft)) {
      const saved = await save();
      if (!saved) return;
      targetId = saved.item.id;
      if (draft!.path !== (item.path ?? '')) { setError('正文已保存。请完成移动文件操作后再切换阅读。'); return; }
    }
    if (navRev !== editorNavigation.current.revision || pendingMediaRef.current) return;
    const scrollTop = detailRef.current?.scrollTop ?? 0;
    setEditingDocuments(current => { const next = new Set(current); documentEditing ? next.delete(targetId) : next.add(targetId); return next; });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => { if (detailRef.current && selectionRef.current === targetId && navRev === editorNavigation.current.revision) detailRef.current.scrollTop = scrollTop; }));
    }
  }

  const searching = !!searchText;
  const searchFailed = searchActive && searching && searchFailure?.key === searchKey;
  const searchPending = searchActive && searching && !searchFailed && matches?.key !== searchKey;
  const searchResults = kind !== 'issue' || matches?.key === searchKey ? matches?.items : undefined;
  const issueItems = kind === 'issue' ? items.filter(candidate => candidate.kind === 'issue' && !candidate.archived) : [];
  const issueById = new Map(issueItems.map(candidate => [candidate.id, candidate]));
  const currentItems = !searching ? items : kind === 'issue'
    ? (searchResults ?? []).map(match => {
        const listed = issueById.get(match.id);
        return listed && listed.revision > match.revision ? listed : match;
      })
    : searchResults ?? items;

  function issuePath(current: ProjectItem) {
    const parents = [], seen = new Set([current.id]);
    let next = current.parentId;
    while (next && !seen.has(next)) {
      const parent = issueById.get(next) ?? items.find(candidate => candidate.id === next && candidate.kind === 'issue');
      if (!parent) break;
      seen.add(next);
      parents.unshift({ id: next, label: parent.title, open: () => { openIssue(parent.id); } });
      next = parent.parentId;
    }
    return parents;
  }

  const filtering = searching || (kind === 'issue' && !!(statusFilter || ownerFilter));
  const visible = currentItems.filter(candidate => {
    if (kind === 'document') {
      return candidate.kind === 'document' && !candidate.deletedAt && candidate.archived === (documentMode === 'archived');
    }
    return candidate.kind === 'issue'
      && !candidate.archived
      && (!statusFilter || statusFilter === candidate.status)
      && (!ownerFilter || ownerFilter === (candidate.ownerId || unassignedOwner));
  });
  const matchingIds = new Set(visible.map(candidate => candidate.id)), visibleIds = new Set(matchingIds);
  if (kind === 'issue' && filtering) {
    for (const match of [...visible]) {
      const seen = new Set([match.id]);
      let parent = issueById.get(match.parentId ?? '');
      while (parent && !seen.has(parent.id)) {
        seen.add(parent.id);
        if (!visibleIds.has(parent.id)) { visible.push(parent); visibleIds.add(parent.id); }
        parent = issueById.get(parent.parentId ?? '');
      }
    }
  }
  function changeIssueSort(field: IssueSortField) {
    if (pendingRef.current) return;
    setIssueSort(current => {
      if (current?.field !== field) return { field, direction: 'ascending' };
      return current.direction === 'ascending' ? { field, direction: 'descending' } : null;
    });
  }
  function rows(parentId: string | null, depth: number, seen = new Set<string>()): ItemTableRow[] {
    return visible
      .filter(candidate => (candidate.parentId ?? null) === parentId || (depth === 0 && !visibleIds.has(candidate.parentId ?? '')))
      .sort((a, b) => compareIssuesWithSort(a, b, issueSort))
      .flatMap(candidate => {
        if (seen.has(candidate.id)) return [];
        const children = visible.some(child => child.parentId === candidate.id), expanded = children && (filtering || !collapsed.has(candidate.id));
        return [{ item: candidate, depth, children, expanded }, ...(expanded ? rows(candidate.id, depth + 1, new Set(seen).add(candidate.id)) : [])];
      });
  }
  const tableRows = kind !== 'document' ? rows(null, 0) : [];

  const fresh = detail?.item.id === selectedId ? detail : null;
  const conflicted = !!draft && hasDraftChanges(draft) && !!fresh && !fresh.error && (fresh.item.revision !== item?.revision || (item?.kind === 'document' && fresh.hash !== draft.hash));
  const canManage = !!item && !isNewIssueId(item.id) && !pending && !mediaPending && !draft?.dirty;
  const readableDocument = !!documentItem && (!readFailure && !fresh?.error || draft?.hash != null);
  const documentEditing = !!documentItem && readableDocument && editingDocuments.has(documentItem.id) && !documentItem.archived && !documentItem.deletedAt;
  const documentSaveFailure = kind === 'document' && documentItem && draft?.dirty ? documentSaveFailures[documentItem.id] : undefined;
  const readingDocument = kind === 'document' && !!selectedId && !documentItem && !readFailure;
  const documentStatus = documentItem && (documentItem.deletedAt ? '已永久删除' : [
    documentItem.archived ? '已归档' : '',
    autosave.savingId === documentItem.id ? '保存中…' : hasDraftChanges(draft) ? '未保存' : fresh?.error ? '无法读取文件' : '已保存',
  ].filter(Boolean).join(' · '));
  const headingPrefix = `document-${selectedId}`;
  const documentPath = documentFolders(documentItem?.path ?? '').map(({ name, path }) => ({ id: path, label: name, open: () => revealFolder(path) }));

  const actions = (
    <div className="management-actions">
      {kind === 'document' && (documentMode === 'archived' || documentItem?.deletedAt) && (
        <button type="button" className="button secondary compact" disabled={pending} onClick={showDocuments}>返回文档</button>
      )}
      {kind !== 'document' && (
        <button type="button" className="button secondary compact" disabled={pending} onClick={() => { void reload(); if (selectedId && !isNewIssueId(selectedId)) void loadDetail(selectedId); }}>刷新</button>
      )}
      <button ref={kind === 'issue' ? newIssueButton : undefined} type="button" className="button primary compact" disabled={pending || mediaPending} onClick={() => { if (kind === 'document') void createDocument(); else create(); }}>
        新建{itemKinds[kind]}
      </button>
    </div>
  );

  return (
    <main className={`project-management${kind === 'document' ? ` document-workspace${sidebar ? ' with-sidebar' : ''}` : ` table-workspace ${kind}-workspace${selectedId ? ' with-item-detail' : ''}`}`} aria-label={`${itemKinds[kind]}管理`}>
      <ReadingStatus label={readingDocument ? '正在读取文档…' : ''} />
      {kind === 'document' && documentMode === 'archived' && <header className="management-heading"><div><h1>已归档文档</h1></div></header>}
      {kind === 'document' && documentWarnings.length > 0 && <details className="document-warnings" open><summary>文档提示（{documentWarnings.length}）</summary>{documentWarnings.map(warning => <p key={warning}>{warning}</p>)}<p>文件缺失或移动时，请打开原文档，进入编辑并使用“重新关联”。</p></details>}
      <div ref={split.bodyRef} className="management-body" style={split.style}>
        <aside ref={listRef} id={kind === 'document' ? `document-list-${projectId}` : undefined} className="management-list">
          <div ref={split.toolbarRef} className="management-filters">
            <SearchField
              key={`${projectId}:${kind}`}
              inputRef={filterSearchRef}
              value={search}
              onChange={value => {
                if (value.trim() !== searchText) setSearchFailure(null);
                setSearch(value);
              }}
              label="搜索工作项"
              className={kind === 'document' ? 'document-tree-search' : 'issue-search'}
              placeholder={kind === 'document' ? '搜索文档' : '搜索 Issue 标题、编号或正文'}
              clearLabel={kind === 'document' ? '清除文档搜索' : '清除 Issue 搜索'}
              busy={searchPending}
            />
            {kind === 'issue' && (
              <div className="issue-filter-controls" role="group" aria-label="Issue 筛选">
                <IssueSelect ref={statusFilterRef} aria-label="筛选 Issue 状态" value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
                  <option value="">全部状态</option>
                  {issueFilterStatuses.map(status => <option key={status} value={status}>{itemStatuses[status]}</option>)}
                </IssueSelect>
                <IssueSelect
                  ref={ownerFilterRef}
                  aria-label="筛选 Issue 负责人"
                  title={ownerFilter ? issueOwnerLabel(ownerFilter) : undefined}
                  value={ownerFilter}
                  onChange={event => setOwnerFilter(event.target.value)}
                >
                  <option value="">全部负责人</option>
                  <option value={unassignedOwner}>未分配</option>
                  <option value="user">我</option>
                  <option value="agent">Agent</option>
                </IssueSelect>
              </div>
            )}
            {actions}
            {kind === 'document' && documentCreationFeedback && <p className="inline-error management-list-error" role="alert">{documentCreationFeedback}</p>}
            {kind === 'issue' && filtering && (
              <div className="issue-filter-chips" aria-label="已应用筛选" role="group">
                {searching && <RemovableTag removeLabel="清除关键词筛选" title={searchText} onRemove={clearIssueSearch}><span>关键词</span><strong>{searchText}</strong></RemovableTag>}
                {statusFilter && <RemovableTag removeLabel="清除状态筛选" onRemove={() => { setStatusFilter(''); statusFilterRef.current?.focus(); }}><span>状态</span><strong>{itemStatuses[statusFilter]}</strong></RemovableTag>}
                {ownerFilter && <RemovableTag removeLabel="清除负责人筛选" title={issueOwnerLabel(ownerFilter)} onRemove={() => { setOwnerFilter(''); ownerFilterRef.current?.focus(); }}><span>负责人</span><strong>{issueOwnerLabel(ownerFilter)}</strong></RemovableTag>}
              </div>
            )}
          </div>
          {searchFailed && (
            <div className={kind === 'document' ? 'document-search-feedback' : 'issue-search-feedback'} role="alert">
              <span>{kind === 'document' ? '文档搜索失败。' : 'Issue 搜索失败。'} {searchFailure.reason}</span>
              <button type="button" className="text-button" onClick={() => { setSearchFailure(null); setSearchRetry(current => current + 1); filterSearchRef.current?.focus(); }}>重试搜索</button>
            </div>
          )}
          <span className="management-search-status" role="status">{searchPending ? (kind === 'document' ? '正在搜索文档…' : '正在搜索 Issue…') : ''}</span>
          {kind !== 'document' && !selectedId && error && <p className="inline-error management-list-error" role="alert">{error}</p>}
          {kind === 'document' && (
            <DocumentTree
              focusFolder={folderRequest}
              items={visible.map(row => {
                const d = drafts[row.id];
                if (!d) return row;
                const latest = d.item.revision >= row.revision;
                const title = ((d.dirty || latest) && d.item.title.trim()) || row.title;
                const path = latest ? d.item.path ?? row.path : row.path;
                return title === row.title && path === row.path ? row : { ...row, title, path };
              })}
              selectedId={selectedId}
              dirtyIds={new Set(Object.values(drafts).filter(hasDraftChanges).map(d => d.item.id))}
              onSelect={id => { if (!mediaPending) onSelect(id); }}
              onDelete={requestDocumentDeletion}
            />
          )}
          {kind !== 'document' ? (
            <IssueTreeTable
              items={items}
              issueItems={issueItems}
              issueById={issueById}
              visibleCount={visible.length}
              tableRows={tableRows}
              matchingIds={matchingIds}
              selectedId={selectedId}
              loading={loading}
              searchPending={searchPending}
              searchFailed={searchFailed}
              filtering={filtering}
              pending={pending}
              issueSort={issueSort}
              draggingTodo={draggingTodo}
              dropTarget={dropTarget}
              onChangeSort={changeIssueSort}
              onToggleExpand={id => setCollapsed(current => { const next = new Set(current); next.has(id) ? next.delete(id) : next.add(id); return next; })}
              onOpenIssue={openIssue}
              onMoveIssue={(id, parentId, beforeId) => void move(id, parentId, beforeId)}
              onDragStateChange={(nextDragging, nextDrop) => { setDraggingTodo(nextDragging); setDropTarget(nextDrop); }}
            />
          ) : !visible.length && !searchFailed && (
            <p role="status" className="management-empty">
              {searchPending ? '正在搜索文档…' : loading ? '正在读取…' : search ? '没有匹配的内容' : documentMode === 'archived' ? '没有归档内容' : '还没有文档'}
            </p>
          )}
        </aside>

        {kind === 'document' && <DocumentSplitHandle scrollRef={listRef} toolbarRef={split.toolbarRef} label="调整文件树宽度" width={split.widths.tree} min={split.minTree} max={split.maxTree} onResize={width => split.resize('tree', width)} />}

        {(kind === 'document' || selectedId) && (
          <section
            ref={detailRef}
            id={kind === 'document' ? `document-detail-${projectId}` : undefined}
            className="management-detail"
            aria-label="工作项详情"
            tabIndex={kind !== 'document' ? -1 : undefined}
            onKeyDown={event => {
              if (kind === 'document' && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (documentEditing) void save();
              }
              if (kind !== 'document' && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                event.preventDefault();
                closeDetail();
              }
            }}
          >
            {mediaPending && <p className="document-resource-status" role="status">正在插入媒体，请稍后切换文档或阅读模式。</p>}
            {kind === 'document' && error && <p className="inline-error" role="alert">{error}</p>}
            {kind === 'document' ? (
              <DocumentDetailPane
                projectId={projectId}
                selectedId={selectedId}
                items={items}
                draft={draft}
                documentItem={documentItem}
                fresh={fresh}
                readFailure={readFailure}
                documentSaveFailure={documentSaveFailure}
                documentStatus={documentStatus}
                documentPath={documentPath}
                readableDocument={readableDocument}
                readingDocument={readingDocument}
                documentEditing={documentEditing}
                sidebar={sidebar}
                pending={pending}
                savingDocumentNow={savingDocument.current}
                mediaPending={mediaPending}
                canManage={canManage}
                conflicted={conflicted}
                deleteTarget={deleteTarget}
                deleteError={deleteError}
                headingPrefix={headingPrefix}
                media={media}
                documentToolbarRef={documentToolbarRef}
                execute={execute}
                onRetryRead={id => void loadDetail(id)}
                onRevealRootFolder={() => revealFolder(null)}
                onToggleEditing={() => void toggleDocumentMode()}
                onToggleSidebar={() => setSidebar(value => !value)}
                onLocateEditor={locateDocumentEditor}
                onSave={event => { void save(event); }}
                onEdit={edit}
                onPathChange={(id, path) => setDrafts(current => ({ ...current, [id]: { ...current[id], path } }))}
                onAcceptConflictBaseline={(id, latest) => setDrafts(current => ({ ...current, [id]: { ...current[id], item: { ...current[id].item, revision: latest.item.revision }, hash: latest.hash } }))}
                onDiscardChanges={(id, latest) => {
                  clearDocumentSaveFailure(id);
                  setDrafts(current => ({ ...current, [id]: draftOf(latest) }));
                }}
                onRequestDelete={requestDocumentDeletion}
                onCloseDelete={() => { if (!pendingRef.current) setDeleteTarget(null); }}
                onMutate={input => mutate(input)}
                onOpenReference={onOpen}
                onPendingMediaChange={onPendingMediaChange}
              />
            ) : !item || item.kind === 'document' ? (
              !error && <p role="status" className="management-empty">正在读取{itemKinds[kind]}…</p>
            ) : (
              <IssueDetailPanel
                snapshot={snapshot}
                items={items}
                draft={draft!}
                fresh={fresh}
                commentDraft={comments[item.id] ?? ''}
                pending={pending}
                issueBusy={issueBusy()}
                canManage={canManage}
                conflicted={conflicted}
                error={error}
                ancestors={!isNewIssueId(item.id) ? issuePath(item) : []}
                execute={execute}
                onEdit={edit}
                onReasonChange={reason => setDrafts(current => ({ ...current, [item.id]: { ...current[item.id], reason } }))}
                onAcceptConflictBaseline={() => {
                  if (!fresh) return;
                  setDrafts(current => ({ ...current, [item.id]: { ...current[item.id], item: { ...current[item.id].item, revision: fresh.item.revision }, hash: fresh.hash } }));
                }}
                onSave={event => { void save(event); }}
                onMoveParent={parentId => void move(item.id, parentId)}
                onMutate={input => mutate(input)}
                onCommentChange={text => setComments(current => ({ ...current, [item.id]: text }))}
                onSubmitComment={async () => {
                  if (await mutate({ operation: 'comment', id: item.id, expected_revision: item.revision, body: comments[item.id] })) {
                    setComments(current => ({ ...current, [item.id]: '' }));
                  }
                }}
                onLoadOlder={fresh?.nextCursor ? async () => {
                  const generation = ++requestEpoch.current;
                  setPending(true);
                  try {
                    const reply = await execute({ type: 'get_project_item', projectId, itemId: item.id, cursor: fresh.nextCursor! });
                    const older = reply?.projectItem;
                    if (older && generation === requestEpoch.current) {
                      setDetail(current => current?.item.id === item.id ? {
                        ...older,
                        focusedComment: current.focusedComment,
                        item: { ...older.item, comments: [...older.item.comments, ...current.item.comments] },
                        references: [...older.references, ...current.references],
                        referenceLabels: { ...older.referenceLabels, ...current.referenceLabels },
                        backlinks: [...older.backlinks, ...current.backlinks],
                        events: [...older.events, ...current.events],
                        taskIds: [...older.taskIds, ...current.taskIds],
                        referenceErrors: [...(older.referenceErrors ?? []), ...(current.referenceErrors ?? [])],
                      } : current);
                    }
                  } finally {
                    setPending(false);
                  }
                } : undefined}
                onCreateChild={parentId => create(parentId)}
                onEnterSession={onEnterIssueSession ? id => { if (leaveIssueEditor()) onEnterIssueSession(id); } : undefined}
                onClose={closeDetail}
                onOpenReference={onOpen}
                onLocate={onLocate}
              />
            )}
          </section>
        )}

        {kind === 'document' && sidebar && <DocumentSplitHandle key={selectedId} scrollRef={detailRef} toolbarRef={documentToolbarRef} showScrollThumb={!!documentItem} onInsetChange={setContentInset} scrollLabel="滚动文档正文" label="调整大纲宽度" width={split.widths.outline} max={split.maxOutline} reverse onResize={width => split.resize('outline', width)} />}
        {kind === 'document' && sidebar && (
          <DocumentOutlineSidebar
            projectId={projectId}
            items={items}
            fresh={fresh}
            documentBody={documentItem?.body}
            headingPrefix={headingPrefix}
            readableDocument={readableDocument}
            readingDocument={readingDocument}
            contentInset={contentInset}
            onOpen={onOpen}
            onLocate={onLocate}
          />
        )}
      </div>
    </main>
  );
}
