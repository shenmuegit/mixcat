import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FeedStore } from '../../../src/core/feed-store.js';
import { FeedEngine } from '../../../src/core/feed-runtime.js';
import type { SharedAccount } from '../../../src/core/account.js';
import type { FeedCommand } from '../../../src/shared/feed.js';

// Exercise the existing command boundary without starting an external Codex process.
const input = JSON.parse(readFileSync(0, 'utf8'));
const OriginalDate = Date;
const at = input.now ?? '2026-12-13T01:00:00.000Z';
class FixtureDate extends OriginalDate {
  constructor(value?: string | number) { super(value === undefined ? at : value); }
  static now() { return OriginalDate.parse(at); }
}
globalThis.Date = FixtureDate as DateConstructor;
const store = new FeedStore(input.root);
const engine = new FeedEngine({ store, account: {} as SharedAccount, executable: 'fixture', now: () => at,
  nativeFactory() { throw Error('The command oracle must not dispatch native work.'); } });
engine.wake = () => {};
const aliases = new Map<string, string>();
const normalize = (value: any): any => {
  if (typeof value === 'string') {
    for (const [alias, id] of aliases) {
      if (value === id) return alias;
      if (value === `input:${id}`) return `input:${alias}`;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalize(child)]));
  return value;
};
const resolve = (value: any): any => {
  if (typeof value === 'string') return aliases.get(value) ?? value;
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]));
  return value;
};
try {
  await engine.init();
  if (input.queueCleanup) {
    for (const { id, directory } of Array.isArray(input.queueCleanup) ? input.queueCleanup : [input.queueCleanup]) {
      const path = directory ? join(directory, '.mixcat', 'feed', id) : join(input.root, '.runtime', 'client', 'feed', 'collections', id);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'private.txt'), 'fixture data');
      store.transaction(() => store.queueCollectionCleanup(id, directory));
    }
    process.stdout.write(JSON.stringify({ queued: store.pendingCollectionCleanup() }));
    await engine.close();
    process.exit(0);
  }
  const results = [];
  for (const step of input.steps) {
    if (step.seed) {
      const seed = resolve(step.seed);
      if (seed.collection) store.db.prepare('UPDATE feed_collections SET body=? WHERE id=?').run(JSON.stringify(seed.collection), seed.collection.id);
      if (seed.run) store.db.prepare('UPDATE feed_runs SET body=? WHERE id=?').run(JSON.stringify(seed.run), seed.run.id);
      if (seed.entry) store.db.prepare('INSERT INTO feed_entries(id,dedup_key,body) VALUES(?,NULL,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(seed.entry.id, JSON.stringify(seed.entry));
      for (const discovery of seed.discoveries ?? []) store.db.prepare('INSERT INTO feed_discoveries(entry_id,collection_id,actor,collected_at) VALUES(?,?,?,?)').run(discovery.entryId, discovery.collectionId ?? null, JSON.stringify(discovery.actor), at);
      for (const [key, table] of [['collectionId', 'feed_collections'], ['runId', 'feed_runs']] as const) if (seed[key]) {
        const value = JSON.parse(String(store.db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(seed[key])!.body));
        Object.assign(value, seed.changes);
        for (const key of seed.remove ?? []) delete value[key];
        store.db.prepare(`UPDATE ${table} SET body=? WHERE id=?`).run(JSON.stringify(value), seed[key]);
      }
      continue;
    }
    try {
      const reply = await engine.command(resolve(step.command) as FeedCommand);
      if (step.collectionAlias) aliases.set(step.collectionAlias, reply.admission!.collectionId);
      if (step.runAlias) aliases.set(step.runAlias, reply.admission!.runId);
      const { snapshot: _, ...business } = reply;
      results.push({ ok: true, value: normalize(business) });
    } catch (error) { results.push({ ok: false, ...(step.schema ? {} : { error: (error as Error).message }) }); }
  }
  const collections = (await engine.command({ type: 'list_feed_collections' })).collectionPage!.items;
  const saved = [];
  for (const collection of collections) {
    const id = collection.id;
    const detail = (await engine.command({ type: 'get_feed_collection', collectionId: id })).collection!;
    const runs = (await engine.command({ type: 'list_feed_runs', collectionId: id })).runs!.items;
    const history = (await engine.command({ type: 'read_feed_history', collectionId: id })).history!.items;
    saved.push(normalize({ detail, runs, history }));
  }
  process.stdout.write(JSON.stringify({ results, saved, revision: store.revision }));
} finally { await engine.close(); }
