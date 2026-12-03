import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync } from 'node:fs';
import { basename, posix } from 'node:path';
import type { ProjectState } from './model.js';
import { documentFileTitle, emptyManagement, itemNumber, referenceLinksIn, referencesIn, type ItemActor, type ItemBacklink, type ItemDetail, type ItemMutation, type ItemPage, type ItemQuery, type ManagementState, type ProjectItem, type StoredItemReceipt } from '../shared/project-items.js';
import { availableDocumentPath, documentHash, documentPath, hasPendingDocumentChange, readDocument, readLegacyDiscoveryExclusions, sameCaseInsensitiveEntry, suppressLegacyDiscovery, untitledDocument, type DocumentChange } from './project-documents.js';
import { itemMaterialContent, parseWorkContext, type ItemMaterial, type StoredWorkContext } from '../shared/project-items.js';
import { scanProjectDocuments } from './document-discovery.js';

function documentView(state: ProjectState, item: ProjectItem): Pick<ItemDetail, 'item' | 'hash' | 'error' | 'fileModifiedAt'> {
  if (item.kind !== 'document') return { item: structuredClone(item), hash: null, error: null };
  if (item.deletedAt) return { item: { ...structuredClone(item), body: '', acceptance: '', comments: [], fileHash: undefined }, hash: null, error: null };
  try { const file = readDocument(state.project.root, item.path!); return { item: { ...structuredClone(item), body: file.body }, hash: file.hash, error: null, fileModifiedAt: file.modifiedAt }; }
  catch (error) { return { item: structuredClone(item), hash: null, error: error instanceof Error ? error.message : String(error) }; }
}
export function captureWorkContext(state: ProjectState, value: unknown, inherited = false): StoredWorkContext {
  const context = parseWorkContext(value), refs = [...context.references], primaryId = context.primary_issue_id ?? context.primary_todo_id;
  if (primaryId) {
    const primary = state.management?.items.find(item => item.id === primaryId);
    if (!primary || primary.kind === 'document') throw new Error('主工作关联必须指向本项目中存在的 Issue。');
    if (!refs.some(ref => ref.projectId === state.project.id && ref.kind === primary.kind && ref.id === primaryId)) refs.unshift({ projectId: state.project.id, kind: primary.kind, id: primaryId });
  }
  const observed = refs.map(reference => {
    const item = state.management?.items.find(item => reference.projectId === state.project.id && item.id === reference.id && item.kind === reference.kind);
    if (!item) throw new Error('工作关联必须指向本项目中存在的对象。');
    if (item.deletedAt && !inherited) throw new Error('已删除的文档不能作为新的工作关联。');
    const view = documentView(state, item);
    return { ...reference, title: item.title, revision: item.revision, ...(view.hash && !item.deletedAt ? { hash: view.hash } : {}) };
  });
  return { ...context, observed };
}
export function captureItemMaterials(state: ProjectState, ids: string[], commentIds: string[] = []): ItemMaterial[] {
  const materials = ids.map(id => {
    const item = state.management?.items.find(item => item.id === id);
    if (!item || item.deletedAt) throw new Error('核对工作项不属于当前项目、不存在或已删除。');
    const view = documentView(state, item); if (view.error) throw new Error(view.error);
    return { id, kind: item.kind, title: item.title, revision: item.revision, body: view.item.body, acceptance: item.acceptance, issueType: item.issueType,
      ...(item.legacyTodoType ? { legacyTodoType: item.legacyTodoType } : {}), hash: documentHash(itemMaterialContent(view.item)) };
  });
  return [...materials, ...commentIds.map(commentId => {
    const item = state.management?.items.find(item => item.comments.some(comment => comment.id === commentId));
    if (!item) throw new Error('核对评论不属于当前项目或不存在。');
    const comment = item.comments.find(comment => comment.id === commentId)!;
    return { id: item.id, kind: item.kind, title: item.title, revision: item.revision, body: comment.body, acceptance: '', issueType: item.issueType,
      ...(item.legacyTodoType ? { legacyTodoType: item.legacyTodoType } : {}),
      commentId, author: structuredClone(comment.author), createdAt: comment.createdAt, hash: documentHash(JSON.stringify([item.id, comment])) };
  })];
}
export function assertItemMaterials(state: ProjectState, materials: ItemMaterial[]) {
  for (const material of materials) {
    const current = captureItemMaterials(state, material.commentId ? [] : [material.id], material.commentId ? [material.commentId] : [])[0];
    if (current.hash !== material.hash) throw new Error(`工作项「${material.title}」的核对材料已变化，请提交新版本。`);
  }
}
function eventItem({ comments, ...item }: Omit<ProjectItem, 'comments'> & { comments?: ProjectItem['comments'] }) { return structuredClone(item); }
export function observeDocumentChanges(state: ProjectState) {
  const { root } = state.project;
  if (hasPendingDocumentChange(root)) return null;
  const original = state.management ?? emptyManagement(), scan = scanProjectDocuments(root), at = new Date().toISOString();
  const legacyExclusions = readLegacyDiscoveryExclusions(root);
  let management = structuredClone(original);
  const missing = management.items.filter(item => {
    if (item.kind !== 'document' || item.deletedAt || !item.path) return false;
    try { return !existsSync(documentPath(state.project.root, item.path).absolute); } catch { return false; }
  }).map(item => {
    const last = management.events.findLast(event => event.itemId === item.id && (event.after.fileHash || event.before?.fileHash));
    return { item, hash: item.fileHash ?? last?.after.fileHash ?? last?.before?.fileHash };
  });
  for (const path of scan.paths) {
    if (management.items.some(item => item.kind === 'document' && !item.deletedAt && item.path?.toLowerCase() === path.toLowerCase())) continue;
    try {
      const file = readDocument(root, path);
      if (suppressLegacyDiscovery(root, path, file.hash, legacyExclusions)) continue;
      const previous = missing.find(candidate => candidate.hash === file.hash);
      if (previous) { if (scan.warnings.length < 100) scan.warnings.push(`${path}：内容与缺失文档「${previous.item.title}」相同，请打开原文档重新关联；若它是独立资料，可显式注册。`); continue; }
      management = applyItemMutation({ ...state, management }, { request_id: `discover-${randomUUID()}`, operation: 'register', path, title: basename(path).replace(/\.(md|markdown)$/i, '') }, { kind: 'external' }).management;
    } catch (error) { if (scan.warnings.length < 100) scan.warnings.push(`${path}：${error instanceof Error ? error.message : String(error)}`); }
  }
  let changed = false;
  for (const item of management.items.filter(item => item.kind === 'document' && !item.deletedAt)) {
    const view = documentView(state, item), hash = view.hash ?? undefined;
    if (item.fileHash === hash) continue;
    const before = structuredClone(item); item.fileHash = hash; item.revision++; item.updatedAt = at; changed = true;
    management.events.push({ id: randomUUID(), itemId: item.id, operation: 'external_edit', actor: { kind: 'external' }, at, before: eventItem(before), after: eventItem(item), reason: view.error ?? '检测到外部文件修改' });
  }
  if (!isDeepStrictEqual(original.documentWarnings ?? [], scan.warnings)) { management.documentWarnings = scan.warnings; changed = true; }
  if (changed) management.revision++;
  return changed || management.revision !== original.revision ? management : null;
}

function text(value: unknown, name: string, max = 131072): string {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max) throw new Error(`${name}格式或长度不正确。`);
  return value;
}
function descendants(items: ProjectItem[], id: string): ProjectItem[] {
  const result: ProjectItem[] = [], seen = new Set([id]);
  for (const parent of seen) for (const item of items) if (item.parentId === parent) {
    if (seen.has(item.id)) throw new Error('Issue 存在循环父子关系。');
    seen.add(item.id); result.push(item);
  }
  return result;
}
function ancestors(items: ProjectItem[], item: ProjectItem): ProjectItem[] {
  const result: ProjectItem[] = [], seen = new Set([item.id]);
  while (item.parentId) {
    if (seen.has(item.parentId)) throw new Error('Issue 不能移入自身或后代，父子关系不能循环。');
    seen.add(item.parentId);
    const parent = items.find(candidate => candidate.id === item.parentId && candidate.kind !== 'document');
    if (!parent) throw new Error('父 Issue 不存在。');
    result.push(parent); item = parent;
  }
  return result;
}
export function queryProjectItems(state: ProjectState, query: ItemQuery = {}): ItemPage {
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['text', 'kind', 'status', 'ownerId', 'archived', 'cursor', 'limit'].includes(key))) throw new Error('查询参数不正确。');
  const limit = query.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || query.kind !== undefined && !['todo', 'issue', 'document'].includes(query.kind)
    || query.archived !== undefined && typeof query.archived !== 'boolean' || query.cursor !== undefined && (typeof query.cursor !== 'string' || !/^\d+$/.test(query.cursor) || !Number.isSafeInteger(Number(query.cursor)))
    || query.status !== undefined && !['todo', 'doing', 'blocked', 'done', 'canceled', 'open', 'closed', 'active'].includes(query.status)
    || query.ownerId !== undefined && typeof query.ownerId !== 'string') throw new Error('查询范围不正确。');
  const search = text(query.text ?? '', '关键词', 200).trim().toLowerCase(), data = state.management ?? emptyManagement();
  const items = data.items.filter(item => !item.deletedAt && (!query.kind || (query.kind === 'issue' ? item.kind !== 'document' : item.kind === query.kind)) && (!query.status || item.status === query.status || query.status === 'open' && item.status === 'todo')
    && (query.ownerId === undefined || item.ownerId === query.ownerId) && item.archived === (query.archived ?? false))
    .map(item => documentView(state, item)).map(view => ({ ...view.item, body: view.error ?? view.item.body, fileModifiedAt: view.fileModifiedAt }))
    .filter(item => !search || `${itemNumber(item)} ${item.title} ${item.body} ${item.acceptance} ${item.comments.map(comment => comment.body).join(' ')}`.toLowerCase().includes(search))
    .sort((a, b) => Number(itemNumber(b).toLowerCase().startsWith(search)) - Number(itemNumber(a).toLowerCase().startsWith(search)) || a.position - b.position || a.number - b.number);
  const offset = Number(query.cursor ?? 0);
  const documentWarnings = hasPendingDocumentChange(state.project.root)
    ? ['文档存储操作尚未结束。请核对项目文件和存储权限后重启。', ...(data.documentWarnings ?? [])] : data.documentWarnings;
  return { items: items.slice(offset, offset + limit).map(({ body, acceptance, comments, ...item }) => ({ ...item, excerpt: body.slice(0, 180) })), total: items.length,
    nextCursor: offset + limit < items.length ? String(offset + limit) : null, revision: data.revision, documentWarnings };
}
export function readProjectItem(state: ProjectState, id: string, options: { cursor?: string; limit?: number; commentId?: string } = {}): ItemDetail {
  const item = state.management?.items.find(item => item.id === id);
  if (!item) throw new Error('找不到本项目中的工作项。');
  if (options.cursor !== undefined && typeof options.cursor !== 'string') throw new Error('分页游标格式不正确。');
  const limit = options.limit ?? 100, stamp = `${id}:${state.management!.revision}:${state.messages.length}:${state.tasks.length}`;
  const offsetText = options.cursor?.slice(stamp.length + 1) ?? '0', offset = Number(offsetText);
  if (options.cursor !== undefined && (typeof options.cursor !== 'string' || !options.cursor.startsWith(`${stamp}:`) || !/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset))) throw new Error('分页依据已变化或格式不正确，请刷新工作项。');
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('分页数量必须为 1 到 200。');
  const view = documentView(state, item);
  const comments = view.item.comments;
  const focusedComment = options.commentId === undefined ? undefined : comments.find(comment => comment.id === options.commentId);
  if (options.commentId !== undefined && !focusedComment) throw new Error('指定评论不存在或不属于当前工作项。');
  const backlinks: ItemBacklink[] = [], referenceErrors: string[] = [];
  for (const stored of state.management?.items ?? []) {
    if (stored.deletedAt) continue;
    const sourceView = documentView(state, stored), source = sourceView.item;
    if (sourceView.error) referenceErrors.push(`${source.title}：${sourceView.error}`);
    const hasTarget = (body: string) => referencesIn(body, state.project.id).some(reference => reference.id === id && reference.kind === item.kind);
    if (hasTarget(`${source.body}\n\n${source.acceptance}`)) backlinks.push({ itemId: source.id, title: source.title, kind: source.kind });
    for (const comment of source.comments) if (hasTarget(comment.body)) backlinks.push({ itemId: source.id, title: source.title, kind: source.kind, commentId: comment.id });
  }
  const contains = (context?: StoredWorkContext) => context?.primary_issue_id === id || context?.primary_todo_id === id || context?.references.some(reference => reference.id === id && reference.kind === item.kind);
  for (const message of state.messages) if (contains(message.workContext) || referencesIn(typeof message.request.content === 'string' ? message.request.content : JSON.stringify(message.request.content), state.project.id).some(reference => reference.id === id && reference.kind === item.kind)) {
    backlinks.push({ itemId: '', kind: item.kind, title: `${message.fromName} → ${message.toName}`, messageId: message.message_id, taskId: message.sourceTaskId });
  }
  const links = [...referenceLinksIn([view.item.body, view.item.acceptance, ...comments.map(comment => comment.body)].join('\n\n'), state.project.id)];
  const events = (state.management?.events ?? []).filter(event => event.itemId === id), taskIds = state.tasks.filter(task => contains(task.workContext)).map(task => task.id);
  const total = Math.max(comments.length, links.length, backlinks.length, events.length, taskIds.length, referenceErrors.length);
  const page = <T>(values: T[]) => values.slice(Math.max(0, values.length - offset - limit), Math.max(0, values.length - offset));
  const pageLinks = page(links);
  return { ...view, focusedComment: structuredClone(focusedComment), item: { ...view.item, comments: page(comments) }, references: pageLinks.map(([, link]) => link.reference),
    referenceLabels: Object.fromEntries(pageLinks.map(([key, link]) => [key, link.label])), backlinks: page(backlinks), referenceErrors: page(referenceErrors),
    events: page(events).map(event => ({ ...event, before: event.before && eventItem(event.before), after: eventItem(event.after) })), taskIds: page(taskIds),
    nextCursor: offset + limit < total ? `${stamp}:${offset + limit}` : null };
}
export function usesLegacyDocumentName(item: ProjectItem, management: ManagementState): boolean {
  const stem = `document-${item.number}`;
  if (item.kind !== 'document' || item.archived || item.path !== `docs/${stem}.md` || item.title === stem) return false;
  const requests = management.receipts.filter(({ receipt }) => receipt.itemId === item.id);
  const lastContentEvent = management.events.findLast(event => event.itemId === item.id && ['create', 'edit', 'external_edit'].includes(event.operation));
  return requests.some(({ key, input }) => key.startsWith('user::') && input.operation === 'create' && input.path === undefined && !input.nameFromTitle)
    && !requests.some(({ input }) => input.path !== undefined && ['move', 'relink', 'restore'].includes(input.operation))
    && !!lastContentEvent && lastContentEvent.actor.kind !== 'external';
}

function withoutDocumentBody(receipt: StoredItemReceipt): StoredItemReceipt {
  const { body, ...input } = receipt.input;
  return body === undefined ? receipt : { ...receipt, input, bodyHash: documentHash(body) };
}

export function applyItemMutation(state: ProjectState, input: ItemMutation, actor: ItemActor, { alignLegacyName = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.request_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.request_id)) throw new Error('管理请求编号不正确。');
  const key = `${actor.kind}:${actor.nodeId ?? ''}:${input.request_id}`, management = structuredClone(state.management ?? emptyManagement());
  const replay = management.receipts.find(receipt => receipt.key === key);
  if (replay) {
    const original = { key, input, receipt: replay.receipt };
    const candidate = replay.bodyHash !== undefined && typeof input.body === 'string' ? withoutDocumentBody(original) : original;
    if (!isDeepStrictEqual(replay, candidate)) throw new Error('请求编号已用于不同内容，发生冲突。');
    return { management, receipt: replay.receipt, replay: true, documentChange: undefined as DocumentChange | undefined };
  }
  const fields: Record<string, string[]> = {
    create: ['kind', 'title', 'body', 'acceptance', 'issueType', 'parentId', 'priority', 'ownerId', 'path', 'nameFromTitle'],
    edit: ['title', 'body', 'acceptance', 'issueType', 'priority', 'ownerId', 'status', 'nameFromTitle'],
    move: ['parentId', 'beforeId', 'path'], archive: [], restore: [], delete: [], reopen: [], comment: ['body'], register: ['kind', 'path', 'title'], relink: ['path'],
  };
  if (!Object.hasOwn(fields, input.operation) || Object.keys(input).some(key => !['request_id', 'operation', 'id', 'expected_revision', 'expected_hash', 'reason', ...fields[input.operation]].includes(key))) throw new Error('不支持的管理操作或字段。');
  if (input.nameFromTitle !== undefined && (input.nameFromTitle !== true || actor.kind !== 'user' || input.path !== undefined)) throw new Error('仅客户端文档编辑支持按标题命名。');
  const claimedPaths = (id: string) => management.items.flatMap(other => other.id !== id && !other.deletedAt && other.path ? [other.path] : []);
  const reason = text(input.reason ?? '', '变更说明', 4000).trim();
  const before = new Map(management.items.map(item => [item.id, structuredClone(item)]));
  const at = new Date().toISOString();
  let item: ProjectItem;
  let documentChange: DocumentChange | undefined;
  if (input.operation === 'register') {
    if (input.kind !== undefined && input.kind !== 'document') throw new Error('只可注册文档。');
    const path = documentPath(state.project.root, input.path).path;
    const known = management.items.find(item => item.kind === 'document' && !item.deletedAt && item.path?.toLowerCase() === path.toLowerCase());
    if (known) {
      const receipt = { accepted: true as const, requestId: input.request_id, itemId: known.id, revision: known.revision };
      management.revision++; management.receipts.push({ key, input: structuredClone(input), receipt });
      return { management, receipt, replay: false, documentChange };
    }
  }
  if (input.operation === 'create' || input.operation === 'register') {
    const kind = input.operation === 'register' ? 'document' : input.kind;
    if (!['todo', 'issue', 'document'].includes(kind ?? '') || input.id !== undefined || input.expected_revision !== undefined) throw new Error('新工作项类型或标识不正确。');
    item = { id: randomUUID(), kind: kind!, number: Math.max(0, ...management.items.filter(item => item.kind === kind).map(item => item.number)) + 1,
      title: '', body: '', acceptance: '', status: kind === 'todo' ? 'todo' : kind === 'issue' ? 'open' : 'active', priority: 'normal', ownerId: null,
      parentId: input.parentId ?? null, position: management.items.filter(other => other.parentId === (input.parentId ?? null)).length,
      issueType: kind === 'issue' ? 'task' : 'bug', path: null, archived: false, revision: 0, createdAt: at, updatedAt: at, comments: [] };
    management.items.push(item);
    if (item.kind === 'document') {
      const path = input.nameFromTitle ? availableDocumentPath(state.project.root, text(input.title ?? untitledDocument, '标题', 200), claimedPaths(item.id))
        : documentPath(state.project.root, input.path ?? `docs/document-${item.number}.md`);
      if (management.items.some(other => other.id !== item.id && !other.deletedAt && other.path?.toLowerCase() === path.path.toLowerCase())) throw new Error('该文档路径已有管理对象。');
      item.path = path.path;
      if (input.operation === 'register') { const file = readDocument(state.project.root, path.path); item.fileHash = file.hash; item.title = text(input.title ?? basename(path.path), '标题', 200).trim(); }
      else {
        if (existsSync(path.absolute)) throw new Error('文档文件已存在，请刷新文件树后打开，或选择其他路径。');
        const body = text(input.body ?? '', '正文');
        if (input.nameFromTitle && body) throw new Error('客户端新建文档时先保存空文件。');
        documentChange = { path: path.path, target: path.path, before: null, body, operation: input.nameFromTitle ? 'create_empty' : 'write' }; item.fileHash = documentHash(body);
        if (input.nameFromTitle && input.title === undefined) item.title = documentFileTitle(path.path);
      }
    } else if (input.path !== undefined) throw new Error('仅文档接受文件路径。');
  } else {
    const found = management.items.find(item => item.id === input.id);
    if (!found) throw new Error('找不到本项目中的工作项。');
    item = found;
    if (item.deletedAt) throw new Error('该文档已永久删除，无法恢复或更改。');
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision !== item.revision) throw new Error('工作项已更新，版本冲突；请重新读取后保存。');
    if (item.archived && input.operation !== 'restore') throw new Error('请先恢复已归档的工作项。');
  }
  if (input.nameFromTitle && item.kind !== 'document') throw new Error('仅文档支持按标题命名。');
  const previous = before.get(item.id);
  if (input.operation === 'create' || input.operation === 'edit') {
    for (const key of ['title', 'body', 'acceptance'] as const) if (input[key] !== undefined) {
      if (key === 'title' && item.kind === 'document' && input.title === previous?.title) continue;
      if (item.kind === 'document' && key === 'body') {
        const body = text(input.body, '正文');
        if (input.operation === 'edit') {
          const file = readDocument(state.project.root, item.path!);
          if (input.expected_hash !== file.hash) throw new Error('文档已被外部修改，保存发生冲突。');
          documentChange = { path: item.path!, target: item.path!, before: file, body, operation: 'write' }; item.fileHash = documentHash(body);
        }
      } else item[key] = text(input[key], key === 'title' ? '标题' : '正文', key === 'title' ? 200 : 131072);
    }
    if (item.kind !== 'document' || item.title !== previous?.title) item.title = item.title.trim();
    if (!item.title.trim()) throw new Error('标题不能为空。');
    if (input.operation === 'create' && input.nameFromTitle) item.title = documentFileTitle(item.path!);
    if (input.operation === 'edit' && input.nameFromTitle && (item.title !== previous?.title || alignLegacyName)) {
      const original = item.path!;
      const target = availableDocumentPath(state.project.root, item.title, claimedPaths(item.id), original).path;
      const file = readDocument(state.project.root, original);
      if (input.expected_hash !== file.hash) throw new Error('文档已被外部修改，改名发生冲突。');
      if (target !== original) {
        const body = documentChange?.body ?? file.body;
        documentChange = { path: original, target, before: file, body, operation: 'edit_move' };
        item.path = target; item.fileHash = documentHash(body);
      }
      item.title = documentFileTitle(item.path!);
    }
    if (input.priority !== undefined) { if (!['low', 'normal', 'high'].includes(input.priority)) throw new Error('优先级不正确。'); item.priority = input.priority; }
    if (input.ownerId !== undefined) {
      if (input.ownerId !== null && input.ownerId !== 'user' && !state.nodes.some(node => node.id === input.ownerId)
        && !(input.ownerId === item.ownerId && state.archivedNodes?.some(node => node.id === input.ownerId))) throw new Error('负责人必须是当前用户或本项目节点。');
      item.ownerId = input.ownerId;
    }
    if (input.issueType !== undefined) {
      if (item.kind === 'document' || !['task', 'bug', 'enhancement', 'requirement'].includes(input.issueType)) throw new Error('Issue 类型不正确。');
      if (item.kind === 'todo') { if (input.issueType === 'task') delete item.legacyTodoType; else item.legacyTodoType = input.issueType; }
      else item.issueType = input.issueType;
    }
    if (input.status !== undefined) {
      const allowed = item.kind === 'document' ? ['active'] : ['todo', 'open', 'doing', 'blocked', 'done', 'canceled', 'closed'];
      if (!allowed.includes(input.status)) throw new Error('工作项状态不正确。');
      if (['done', 'canceled', 'closed'].includes(input.status) && input.status !== item.status && !reason) throw new Error('完成、取消或关闭需要填写处理说明。');
      if (['done', 'canceled', 'closed'].includes(item.status) && !['done', 'canceled', 'closed'].includes(input.status) && !reason) throw new Error('重开需要填写说明。');
      item.status = input.status;
    }
  } else if (item.kind === 'document' && (input.operation === 'move' || input.operation === 'relink')) {
    const destination = documentPath(state.project.root, input.path);
    if (management.items.some(other => other.id !== item.id && !other.deletedAt && other.path?.toLowerCase() === destination.path.toLowerCase())) throw new Error('目标路径已经注册为其他文档。');
    if (input.operation === 'move') {
      const original = item.path!, root = state.project.root;
      const file = readDocument(root, original);
      if (input.expected_hash !== file.hash) throw new Error('文档已被外部修改，移动发生冲突。');
      if (destination.path !== original) {
        const caseOnly = posix.dirname(original) === posix.dirname(destination.path) && original.toLowerCase() === destination.path.toLowerCase();
        if (existsSync(destination.absolute) && !(caseOnly && sameCaseInsensitiveEntry(documentPath(root, original).absolute, destination.absolute))) throw new Error('目标文档文件已存在，不能覆盖。');
        documentChange = { path: original, target: destination.path, before: file, body: file.body, operation: caseOnly ? 'edit_move' : 'move' };
      }
      item.fileHash = file.hash;
    } else item.fileHash = readDocument(state.project.root, destination.path).hash;
    item.path = destination.path;
  } else if (input.operation === 'move') {
    if (item.kind === 'document' || input.parentId !== null && typeof input.parentId !== 'string') throw new Error('请选择有效父 Issue 或移至根级。');
    item.parentId = input.parentId;
    const siblings = management.items.filter(other => other.id !== item.id && !other.archived && other.kind !== 'document' && other.parentId === item.parentId).sort((a, b) => a.position - b.position || a.number - b.number);
    const index = input.beforeId ? siblings.findIndex(other => other.id === input.beforeId) : siblings.length;
    if (index < 0) throw new Error('排序目标必须是同级有效 Issue。');
    siblings.splice(index, 0, item); siblings.forEach((sibling, index) => { sibling.position = index; });
  } else if (input.operation === 'comment') {
    if (item.kind === 'document') throw new Error('评论属于 Issue。');
    const body = text(input.body, '评论').trim(); if (!body) throw new Error('评论不能为空。');
    item.comments.push({ id: randomUUID(), body, author: structuredClone(actor), createdAt: at });
  } else if (input.operation === 'reopen') {
    if (item.kind === 'document') throw new Error('文档不使用重开状态。');
    if (!reason) throw new Error('重开需要填写说明。');
    item.status = item.kind === 'todo' ? 'todo' : 'open';
    for (const parent of ancestors(management.items, item)) if (['done', 'canceled', 'closed'].includes(parent.status)) parent.status = parent.kind === 'todo' ? 'todo' : 'open';
  } else if (input.operation === 'delete') {
    if (item.kind !== 'document') throw new Error('只有文档支持删除，Issue 请使用归档。');
    const file = readDocument(state.project.root, item.path!);
    if (input.expected_hash !== file.hash) throw new Error('文档已被外部修改，删除发生冲突。');
    documentChange = { path: item.path!, target: item.path!, before: { hash: file.hash }, body: '', operation: 'delete' };
    item.deletedAt = at; item.archived = true; delete item.fileHash;
    management.receipts = management.receipts.map(receipt => receipt.receipt.itemId === item.id ? withoutDocumentBody(receipt) : receipt);
  } else if (input.operation === 'archive' || input.operation === 'restore') {
    const branch = [item, ...(item.kind !== 'document' ? descendants(management.items, item.id) : [])];
    for (const member of branch) member.archived = input.operation === 'archive';
    if (input.operation === 'restore') for (const parent of ancestors(management.items, item)) parent.archived = false;
  } else if (input.operation !== 'register') throw new Error('此工作项不支持该操作。');
  if (actor.kind === 'user' && item.kind === 'document' && input.path && item.path !== previous?.path && ['move', 'relink'].includes(input.operation)) {
    item.title = documentFileTitle(item.path!);
  }
  if (item.parentId !== null && item.kind === 'document') throw new Error('文档不支持父子结构。');
  for (const candidate of management.items.filter(candidate => candidate.kind !== 'document' && !candidate.archived)) {
    const parents = ancestors(management.items, candidate);
    if (parents.some(parent => parent.archived)) throw new Error('父 Issue 已归档，请先恢复。');
    if (!['done', 'canceled', 'closed'].includes(candidate.status) && parents.some(parent => ['done', 'canceled', 'closed'].includes(parent.status))) {
      if (input.status && ['done', 'canceled', 'closed'].includes(input.status)) throw new Error('仍有未完成子项，不能结束父 Issue。');
      throw new Error('请先重开已结束的父 Issue，再增加或恢复未完成工作。');
    }
  }
  for (const changed of management.items) {
    const previous = before.get(changed.id) ?? null;
    if (!isDeepStrictEqual(previous, changed)) {
      changed.revision++; changed.updatedAt = at;
      management.events.push({ id: randomUUID(), itemId: changed.id, operation: input.operation, actor: structuredClone(actor), at, before: previous && eventItem(previous), after: eventItem(changed),
        ...(input.operation === 'comment' ? { commentId: changed.comments.at(-1)!.id } : {}), reason });
    }
  }
  management.revision++;
  const receipt = { accepted: true as const, requestId: input.request_id, itemId: item.id, revision: item.revision };
  const stored = { key, input: structuredClone(input), receipt };
  management.receipts.push(item.kind === 'document' ? withoutDocumentBody(stored) : stored);
  return { management, receipt, replay: false, documentChange };
}
