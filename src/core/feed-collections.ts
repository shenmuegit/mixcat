import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { marked } from 'marked';
import { decodeString } from 'micromark-util-decode-string';
import type { FeedAdmission, FeedCollection, FeedCollectionCommand, FeedConversationEntry, FeedInput, FeedPage, FeedRun, FeedRunInput, FeedTrigger } from '../shared/feed.js';
import { FeedStore, feedCollectionDataPath } from './feed-store.js';
import { FeedService } from './feed.js';
import { feedScheduleSchema, feedTimeZoneSchema } from './feed-scheduler.js';
import { ensureProjectDirectory } from './paths.js';
import { requireProjectDirectoryWritable } from './project-deletion.js';

export const feedId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const text = z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 256 * 1024, '文字超过 256 KiB。');
const sourcePreferences = z.string().refine(value => Buffer.byteLength(value, 'utf8') <= 64 * 1024, '来源偏好超过 64 KiB。');
export const feedCapabilities = z.strictObject({ model: z.string().min(1).max(200).nullable(), reasoningEffort: z.string().min(1).max(200).nullable().optional(), skills: z.array(z.strictObject({ name: z.string().min(1), path: z.string().min(1) })).max(100), plugins: z.array(z.strictObject({ id: z.string().min(1), name: z.string().min(1) })).max(100) });
const inputSchema = z.strictObject({ capabilities: feedCapabilities.optional(), text, materialEntryIds: z.array(feedId).max(50).refine(ids => new Set(ids).size === ids.length).optional() });
const triggerSchema = z.enum(['collect', 'message', 'schedule', 'catchup', 'research']);
const runInputSchema = z.strictObject({ trigger: triggerSchema, text, entryIds: inputSchema.shape.materialEntryIds, coverageWindow: z.strictObject({ start: z.iso.datetime({ offset: true }), end: z.iso.datetime({ offset: true }) }).refine(window => Date.parse(window.start) < Date.parse(window.end), '覆盖时段必须递增。').optional(), scheduleRevision: z.number().int().positive().optional() });
const changesSchema = z.strictObject({ name: z.string().trim().min(1).max(512).optional(), instruction: text.optional(), sourcePreferences: sourcePreferences.optional(), capabilities: feedCapabilities.optional() });
const pageFields = { collectionId: feedId, runId: feedId.optional(), cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional() };
export const collectionCommandSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list_feed_collections'), cursor: z.string().max(4096).optional(), limit: z.number().int().min(1).max(200).optional() }),
  z.strictObject({ type: z.literal('get_feed_execution_comparison'), timeZone: feedTimeZoneSchema }),
  z.strictObject({ type: z.literal('set_feed_schedule'), collectionId: feedId, expectedRevision: z.number().int().positive(), requestId: feedId, schedule: feedScheduleSchema }),
  z.strictObject({ type: z.enum(['pause_feed_schedule', 'resume_feed_schedule']), collectionId: feedId, expectedRevision: z.number().int().positive(), requestId: feedId }),
  z.strictObject({ type: z.literal('create_feed_collection'), requestId: feedId, name: z.string().trim().min(1).max(512), directory: z.string().min(1).max(32768).optional(), instruction: text, sourcePreferences: sourcePreferences.optional(), input: inputSchema, trigger: z.enum(['collect', 'research', 'message']).optional(), capabilities: feedCapabilities.optional() }),
  z.strictObject({ type: z.literal('get_feed_collection'), collectionId: feedId }),
  z.strictObject({ type: z.enum(['connect_feed_notion', 'read_feed_notion']), collectionId: feedId }),
  z.strictObject({ type: z.literal('search_feed_notion'), collectionId: feedId, query: z.string().trim().max(200) }),
  z.strictObject({ type: z.literal('list_feed_notion_pages'), collectionId: feedId, section: z.enum(['private', 'shared']), cursor: z.string().min(1).max(4096).optional() }),
  z.strictObject({ type: z.literal('list_feed_notion_children'), collectionId: feedId, pageId: z.string().min(1).max(2048) }),
  z.strictObject({ type: z.literal('create_feed_notion_page'), collectionId: feedId, workspaceId: z.string().min(1).max(200), parentPageId: z.string().min(1).max(2048), title: z.string().trim().min(1).max(200), expectedRevision: z.number().int().positive(), requestId: feedId }),
  z.strictObject({ type: z.literal('set_feed_notion_target'), collectionId: feedId, workspaceId: z.string().min(1).max(200), pageId: z.string().min(1).max(2048).nullable(), expectedRevision: z.number().int().positive(), requestId: feedId }),
  z.strictObject({ type: z.literal('edit_feed_collection'), collectionId: feedId, expectedRevision: z.number().int().positive(), requestId: feedId, changes: changesSchema }),
  z.strictObject({ type: z.enum(['run_feed_collection', 'send_feed_message']), collectionId: feedId, input: inputSchema, requestId: feedId }),
  z.strictObject({ type: z.enum(['stop_feed_run', 'cancel_feed_run', 'reconcile_feed_run']), runId: feedId, requestId: feedId }),
  z.strictObject({ type: z.literal('steer_feed_run'), runId: feedId, activeRunId: feedId, requestId: feedId }),
  z.strictObject({ type: z.literal('continue_feed_queue'), collectionId: feedId, requestId: feedId }),
  z.strictObject({ type: z.literal('delete_feed_collection'), collectionId: feedId, expectedRevision: z.number().int().positive(), requestId: feedId }),
  z.strictObject({ type: z.enum(['read_feed_history', 'list_feed_runs', 'list_feed_results', 'list_feed_failures']), ...pageFields }),
  z.strictObject({ type: z.literal('load_feed_native_history'), collectionId: feedId, cursor: z.string().max(4096).optional() }),
  z.strictObject({ type: z.literal('feed_capabilities'), collectionId: feedId.optional(), modelsOnly: z.boolean().optional() }),
  z.strictObject({ type: z.literal('respond_feed_native'), collectionId: feedId, requestKey: z.string().min(1), result: z.unknown() }),
]);
export const collectionCommandTypes = ['list_feed_collections', 'get_feed_execution_comparison', 'set_feed_schedule', 'pause_feed_schedule', 'resume_feed_schedule', 'create_feed_collection', 'get_feed_collection', 'edit_feed_collection', 'run_feed_collection', 'send_feed_message', 'stop_feed_run', 'cancel_feed_run', 'reconcile_feed_run', 'steer_feed_run', 'continue_feed_queue', 'delete_feed_collection', 'read_feed_history', 'list_feed_runs', 'list_feed_results', 'list_feed_failures', 'load_feed_native_history', 'feed_capabilities', 'respond_feed_native', 'connect_feed_notion', 'read_feed_notion', 'search_feed_notion', 'list_feed_notion_pages', 'list_feed_notion_children', 'create_feed_notion_page', 'set_feed_notion_target'];
export const activeFeedRun = (run: FeedRun) => ['starting', 'running', 'stopping', 'needs_reconciliation'].includes(run.status);
export const feedNow = () => new Date().toISOString();

function readCollection(value: unknown): FeedCollection {
  const { deletedAt, ...stored } = JSON.parse(String(value));
  return { schedule: { frequency: 'manual' }, scheduleRevision: 0, scheduleCoverageStart: null, nextDueAt: null, sourcePreferences: '', ...stored };
}

// All durable collection operations share the entry service's SQLite writer and receipts.
export class FeedCollections {
  private entries: FeedService;
  constructor(readonly store: FeedStore) { this.entries = new FeedService(store); }
  list(): FeedCollection[] { return this.store.db.prepare("SELECT body FROM feed_collections WHERE json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid").all().map(row => readCollection(row.body)); }
  listPage(cursor?: string, limit = 50): FeedPage<FeedCollection> {
    const scope = JSON.stringify(['collections', false]); let before = Number.MAX_SAFE_INTEGER;
    if (cursor) { let value; try { value = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { throw Error('分页游标无效。'); } if (!Array.isArray(value) || value.length !== 2 || value[0] !== scope || !Number.isSafeInteger(value[1]) || value[1] < 1) throw Error('分页游标不属于本次查询。'); before = value[1]; }
    const rows = this.store.db.prepare("SELECT rowid AS seq,id FROM feed_collections WHERE rowid<? AND json_extract(body,'$.deletedAt') IS NULL ORDER BY rowid DESC LIMIT ?").all(before, limit + 1);
    return { items: rows.slice(0, limit).map(row => this.get(String(row.id))), revision: this.store.revision, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify([scope, Number(rows[limit - 1].seq)])).toString('base64url') : null };
  }
  latestResult(id: string) {
    const row = this.store.db.prepare("SELECT e.id,json_extract(e.body,'$.title') AS title,coalesce(json_extract(e.body,'$.aiSummary'),json_extract(e.body,'$.body')) AS excerpt,d.collected_at FROM feed_discoveries d JOIN feed_entries e ON e.id=d.entry_id WHERE d.collection_id=? AND json_extract(e.body,'$.deletedAt') IS NULL ORDER BY d.id DESC LIMIT 1").get(id);
    if (!row) return null;
    const parts: string[] = [];
    // Parse before truncation so long links and reference definitions remain complete.
    marked.walkTokens(marked.lexer(String(row.excerpt)), token => {
      if (token.type === 'table') for (const cell of [...token.header, ...token.rows.flat()]) cell.tokens.push({ type: 'text', raw: ' ', text: ' ' });
      if (['heading', 'paragraph', 'code', 'list_item', 'br', 'hr'].includes(token.type)) parts.push(' ');
      if (token.type !== 'html' && token.type !== 'def' && 'text' in token && !('tokens' in token && token.tokens?.length))
        parts.push(token.type === 'code' || token.type === 'codespan' ? token.text : decodeString(token.text));
    });
    const excerpt = [...parts.join('').replace(/\s+/g, ' ').trim()].slice(0, 280).join('');
    return { entryId: String(row.id), title: String(row.title), excerpt, collectedAt: String(row.collected_at) };
  }
  find(id: string): FeedCollection | undefined {
    feedId.parse(id);
    const row = this.store.db.prepare("SELECT body FROM feed_collections WHERE id=? AND json_extract(body,'$.deletedAt') IS NULL").get(id);
    return row && readCollection(row.body);
  }
  get(id: string): FeedCollection {
    const collection = this.find(id);
    if (!collection) throw new Error('采集任务不存在。');
    return collection;
  }
  save(collection: FeedCollection) { this.store.db.prepare('INSERT INTO feed_collections VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(collection.id, JSON.stringify(collection)); this.store.bumpRevision(); }
  runs(collectionId?: string): FeedRun[] { return this.store.db.prepare(`SELECT r.body FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE json_extract(c.body,'$.deletedAt') IS NULL ${collectionId ? 'AND r.collection_id=?' : ''} ORDER BY r.seq`).all(...(collectionId ? [collectionId] : [])).map(row => this.withCounts(JSON.parse(String(row.body)))); }
  run(id: string): FeedRun { const row = this.store.db.prepare("SELECT r.body FROM feed_runs r JOIN feed_collections c ON c.id=r.collection_id WHERE r.id=? AND json_extract(c.body,'$.deletedAt') IS NULL").get(id); if (!row) throw new Error('采集运行不存在。'); return this.withCounts(JSON.parse(String(row.body))); }
  saveRun(run: FeedRun) { this.store.db.prepare('INSERT INTO feed_runs(id,collection_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(run.id, run.collectionId, JSON.stringify(run)); this.store.bumpRevision(); }
  delete(id: string) {
    const db = this.store.db;
    const owned = db.prepare(`SELECT DISTINCT d.entry_id FROM feed_discoveries d WHERE d.collection_id=?
      AND NOT EXISTS (SELECT 1 FROM feed_discoveries other WHERE other.entry_id=d.entry_id AND other.collection_id IS NOT d.collection_id)`).all(id);
    this.entries.deleteEntries(owned.map(row => String(row.entry_id)));
    db.prepare('DELETE FROM feed_discoveries WHERE collection_id=?').run(id);
    db.prepare("UPDATE feed_entries SET body=json_remove(body,'$.answerOrigin') WHERE json_extract(body,'$.answerOrigin.collectionId')=?").run(id);
    this.entries.retireReceipts(`json_extract(input,'$.actor.collectionId')=? OR json_extract(input,'$.input.collectionId')=?
      OR json_extract(input,'$.input.id')=? OR json_extract(response,'$.collectionId')=? OR json_extract(response,'$.run.collectionId')=?
      OR json_extract(input,'$.input.runId') IN (SELECT id FROM feed_runs WHERE collection_id=?)
      OR json_extract(response,'$.runId') IN (SELECT id FROM feed_runs WHERE collection_id=?)`, id, id, id, id, id, id, id);
    db.prepare('DELETE FROM feed_source_failures WHERE run_id IN (SELECT id FROM feed_runs WHERE collection_id=?)').run(id);
    db.prepare('DELETE FROM feed_history WHERE collection_id=?').run(id);
    db.prepare('DELETE FROM feed_runs WHERE collection_id=?').run(id);
    db.prepare('DELETE FROM feed_collections WHERE id=?').run(id);
    this.store.bumpRevision();
  }
  create(command: Extract<FeedCollectionCommand, { type: 'create_feed_collection' }>): FeedAdmission {
    command = collectionCommandSchema.parse(command) as typeof command;
    return this.entries.request(command.requestId, command, { kind: 'user' }, () => {
      let directory: string | undefined;
      const id = randomUUID();
      if (command.directory) {
        try {
          directory = ensureProjectDirectory(command.directory);
          requireProjectDirectoryWritable(feedCollectionDataPath(this.store.root, id, directory));
        } catch (error) { throw new Error(`采集工作目录无效：${error instanceof Error ? error.message : '无法读取目录'}`); }
      }
      const at = feedNow(), collection: FeedCollection = { ...(directory ? { directory } : {}), schedule: { frequency: 'manual' }, scheduleRevision: 0, scheduleCoverageStart: null, nextDueAt: null, id, name: command.name, instruction: command.instruction, sourcePreferences: command.sourcePreferences ?? '', instructionRevision: 1, revision: 1, capabilities: command.capabilities ?? { model: null, skills: [], plugins: [] }, threadId: null, queueHeld: false, createdAt: at, updatedAt: at };
      this.save(collection);
      return this.admit(collection.id, command.input, command.trigger ?? 'message', command.requestId);
    });
  }
  enqueue(collectionId: string, input: FeedInput, trigger: FeedTrigger, requestId: string): FeedAdmission {
    feedId.parse(collectionId); feedId.parse(requestId); input = inputSchema.parse(input); triggerSchema.parse(trigger);
    return this.entries.request(requestId, { collectionId, input, trigger }, { kind: 'user' }, () => this.admit(collectionId, input, trigger, requestId));
  }
  enqueueRun(collectionId: string, input: FeedRunInput, requestId: string): FeedAdmission {
    feedId.parse(collectionId); feedId.parse(requestId); input = runInputSchema.parse(input);
    return this.entries.request(requestId, { collectionId, input }, { kind: 'user' }, () => this.admit(collectionId, { text: input.text, materialEntryIds: input.entryIds }, input.trigger, requestId, input));
  }
  private admit(collectionId: string, input: FeedInput, trigger: FeedTrigger, requestId: string, metadata?: FeedRunInput): FeedAdmission {
    const collection = this.get(collectionId);
    const materials = (input.materialEntryIds ?? []).map(id => {
      const entry = this.entries.getEntry(id);
      return { entryId: id, revision: entry.revision, title: entry.title, body: entry.body };
    });

    const inputSnapshot = { text: input.text, materials, ...(input.capabilities ? { capabilities: input.capabilities } : {}) };
    if (Buffer.byteLength(JSON.stringify(inputSnapshot), 'utf8') > 1024 * 1024) throw new Error('输入素材总量超过 1 MiB。');

    if (input.capabilities && !isDeepStrictEqual(collection.capabilities, input.capabilities)) { collection.capabilities = input.capabilities; collection.revision++; collection.updatedAt = feedNow(); this.save(collection); }
    const equivalent = trigger === 'collect' && this.runs(collectionId).find(run => ['queued', 'waiting_account'].includes(run.status) && run.trigger === trigger && isDeepStrictEqual(run.inputSnapshot, inputSnapshot) && isDeepStrictEqual(run.coverageWindow, metadata?.coverageWindow) && run.scheduleRevision === metadata?.scheduleRevision);
    if (equivalent) return { accepted: true, requestId, collectionId, runId: equivalent.id };
    const run: FeedRun = { id: randomUUID(), collectionId, trigger, status: 'queued', dispatchState: 'not_sent', ...(metadata?.coverageWindow ? { coverageWindow: metadata.coverageWindow } : {}), ...(metadata?.scheduleRevision ? { scheduleRevision: metadata.scheduleRevision } : {}), inputSnapshot, instructionSnapshot: null, sourcePreferencesSnapshot: null, instructionRevision: null, capabilitiesSnapshot: null, threadId: null, turnId: null, createdAt: feedNow(), startedAt: null, completedAt: null, error: null, counts: { new: 0, duplicate: 0, suppressed: 0, failed: 0 }, outcome: null };
    this.saveRun(run);
    this.historySave({ id: `input:${run.id}`, seq: 0, collectionId, runId: run.id, threadId: null, turnId: null, itemId: null, source: 'user', text: input.text, createdAt: run.createdAt, completed: true, revision: 1 });
    return { accepted: true, requestId, collectionId, runId: run.id };
  }
  edit(id: string, expectedRevision: number, changes: { name?: string; instruction?: string; sourcePreferences?: string; capabilities?: FeedCollection['capabilities'] }, requestId: string): FeedCollection {
    feedId.parse(id); feedId.parse(requestId); changes = changesSchema.parse(changes);
    return this.entries.request(requestId, { id, expectedRevision, changes }, { kind: 'user' }, () => { const collection = this.get(id); if (collection.revision !== expectedRevision) throw new Error('采集任务版本冲突。'); if ((changes.instruction !== undefined && changes.instruction !== collection.instruction) || (changes.sourcePreferences !== undefined && changes.sourcePreferences !== collection.sourcePreferences)) collection.instructionRevision++; Object.assign(collection, changes, { revision: collection.revision + 1, updatedAt: feedNow() }); this.save(collection); return collection; });
  }
  start(id: string): FeedRun | null {
    return this.store.transaction(() => {
      const run = this.run(id), collection = this.get(run.collectionId), all = this.runs();
      if (!['queued', 'waiting_account'].includes(run.status) || run.turnId || (run.dispatchState && run.dispatchState !== 'not_sent') || collection.queueHeld || all.some(other => other.collectionId === collection.id && activeFeedRun(other)) || all.filter(activeFeedRun).length >= 2) return null;
      run.status = 'starting'; run.dispatchState = 'not_sent'; run.instructionSnapshot = collection.instruction; run.sourcePreferencesSnapshot = collection.sourcePreferences; run.instructionRevision = collection.instructionRevision; run.capabilitiesSnapshot = run.inputSnapshot.capabilities ?? collection.capabilities; run.startedAt = feedNow(); run.threadId = collection.threadId;
      this.saveRun(run); return run;
    });
  }
  withCounts(run: FeedRun): FeedRun {
    run.sourcePreferencesSnapshot ??= null;
    const rows = this.store.db.prepare("SELECT json_extract(response,'$.outcome') AS outcome,count(*) AS count FROM feed_receipts WHERE json_extract(input,'$.actor.runId')=? GROUP BY outcome").all(run.id);
    run.counts = { new: 0, duplicate: 0, suppressed: 0, failed: 0 };
    for (const row of rows) { const key = row.outcome === 'suppressed_deleted' ? 'suppressed' : row.outcome; if (key === 'new' || key === 'duplicate' || key === 'suppressed') run.counts[key] = Number(row.count); }
    run.counts.failed = Number(this.store.db.prepare('SELECT count(*) AS count FROM feed_source_failures WHERE run_id=?').get(run.id)!.count);
    if (run.status === 'completed') run.outcome = run.counts.failed ? (run.counts.new + run.counts.duplicate + run.counts.suppressed ? 'partial' : 'failed') : run.counts.new ? 'success' : 'zero';
    else if (run.status === 'failed') run.outcome = 'failed';
    return run;
  }
  historyGet(id: string): FeedConversationEntry | null { const row = this.store.db.prepare('SELECT seq,body FROM feed_history WHERE id=?').get(id); return row ? { ...JSON.parse(String(row.body)), seq: Number(row.seq) } : null; }
  historySave(entry: FeedConversationEntry): FeedConversationEntry {
    this.store.db.prepare('INSERT INTO feed_history(id,collection_id,thread_id,turn_id,item_id,body) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET thread_id=excluded.thread_id,turn_id=excluded.turn_id,item_id=excluded.item_id,body=excluded.body').run(entry.id, entry.collectionId, entry.threadId, entry.turnId, entry.itemId, JSON.stringify(entry)); this.store.bumpRevision(); return this.historyGet(entry.id)!;
  }
  page<T>(kind: 'history' | 'runs' | 'results' | 'failures', collectionId: string, runId?: string, cursor?: string, limit = 50): FeedPage<T> {
    this.get(collectionId); z.number().int().min(1).max(200).parse(limit);
    if (runId && this.run(runId).collectionId !== collectionId) throw new Error('运行不属于该采集任务。');
    const scope = JSON.stringify([kind, collectionId, runId ?? null]); let before = Number.MAX_SAFE_INTEGER;
    if (cursor) { let decoded; try { decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch { throw new Error('分页游标无效。'); } if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== scope || !Number.isSafeInteger(decoded[1]) || decoded[1] < 1) throw new Error('分页游标不属于本次查询。'); before = decoded[1]; }
    let rows: any[];
    if (kind === 'results') rows = this.store.db.prepare(`SELECT d.id AS seq,d.entry_id,d.actor,d.collected_at,e.body FROM feed_discoveries d JOIN feed_entries e ON e.id=d.entry_id WHERE d.collection_id=? AND d.id<? AND json_extract(e.body,'$.deletedAt') IS NULL ${runId ? "AND coalesce(json_extract(d.actor,'$.runId'),json_extract(e.body,'$.answerOrigin.runId'))=?" : ''} ORDER BY d.id DESC LIMIT ?`).all(collectionId, before, ...(runId ? [runId] : []), limit + 1);
    else if (kind === 'failures') rows = this.store.db.prepare(`SELECT f.seq,f.body FROM feed_source_failures f JOIN feed_runs r ON r.id=f.run_id WHERE r.collection_id=? AND f.seq<? ${runId ? 'AND f.run_id=?' : ''} ORDER BY f.seq DESC LIMIT ?`).all(collectionId, before, ...(runId ? [runId] : []), limit + 1);
    else rows = this.store.db.prepare(`SELECT seq,body FROM feed_${kind === 'history' ? 'history' : 'runs'} WHERE collection_id=? AND seq<? ${runId ? kind === 'history' ? "AND json_extract(body,'$.runId')=?" : 'AND id=?' : ''} ORDER BY seq DESC LIMIT ?`).all(collectionId, before, ...(runId ? [runId] : []), limit + 1);
    const items = rows.slice(0, limit).map(row => { const value = JSON.parse(String(row.body)); return kind === 'history' ? { ...value, seq: Number(row.seq) } : kind === 'runs' ? this.withCounts(value) : kind === 'results' ? { discoveryId: Number(row.seq), entryId: row.entry_id, title: value.title, actor: JSON.parse(row.actor), answerOrigin: value.answerOrigin ?? null, collectedAt: row.collected_at } : { ...value, id: Number(row.seq) }; });
    return { items, revision: this.store.revision, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify([scope, Number(rows[limit - 1].seq)])).toString('base64url') : null };
  }
}
