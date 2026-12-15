import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixturePath, seed } from './records.mjs';

const [op, input] = process.argv.slice(2);
const root = fixturePath(input);
if (op === 'create') seed('scheduled', root);
const dir = join(root, '.runtime/client/feed');
const lock = new DatabaseSync(join(dir, 'writer.sqlite'));
try {
  try { lock.exec('BEGIN EXCLUSIVE'); }
  catch { throw Error('采集数据已由其他工作台打开'); }
  if (op === 'hold') {
    console.log('owned');
    await new Promise<void>(end => { process.stdin.once('end', end); process.stdin.resume(); });
  } else if (op === 'create' || op === 'snapshot') {
    const db = new DatabaseSync(join(dir, 'feed.sqlite'), { readOnly: true });
    try {
      const rows = (sql: string) => db.prepare(sql).all().map(row => JSON.parse(String(row.body)));
      const decode = (value: unknown) => { try { return JSON.parse(String(value)); } catch { return value; } };
      const receipts = db.prepare('SELECT key,input,response FROM feed_receipts ORDER BY rowid').all()
        .map(row => ({key: decode(row.key), input: decode(row.input), response: decode(row.response)}));
      console.log(JSON.stringify({
        ...db.prepare('SELECT revision,generation FROM feed_meta WHERE id=1').get(),
        collections: rows('SELECT body FROM feed_collections ORDER BY rowid'),
        runs: rows('SELECT body FROM feed_runs ORDER BY seq'),
        history: rows('SELECT body FROM feed_history ORDER BY seq'), receipts
      }));
    } finally { db.close(); }
  } else throw Error('Unsupported test operation');
} finally { lock.close(); }
