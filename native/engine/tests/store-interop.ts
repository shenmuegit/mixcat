// An independent SQLite reader/writer to test the cross-process contract.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fixturePath } from './records.mjs';

const [op, input, value] = process.argv.slice(2);
const root = fixturePath(input);
const file = (name: string) => join(root, '.mixcat/state', name + '.sqlite');
let lock: DatabaseSync | undefined;
try {
  if (op !== 'read' && op !== 'save') {
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, '.mixcat/state/project-deletion.lock')))
        throw Error('此目录或其上级目录已有确认的永久删除操作。');
    }
    lock = new DatabaseSync(file('writer'));
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { throw Error('项目已由其他 Mixcat 工作台打开，请先关闭该工作台后重试。'); }
  }
  if (op === 'hold' || op === 'claim') {
    console.log('owned');
    if (op === 'hold') await new Promise<void>(end => { process.stdin.once('end', end); process.stdin.resume(); });
  } else if (op === 'save' || op === 'read' || op === 'claim-read') {
    const db = new DatabaseSync(file('workflow'), { readOnly: op !== 'save' });
    try {
      if (op === 'save') db.prepare("UPDATE project_state SET body=json_set(body,'$.project.name',?) WHERE id=1").run(value);
      else console.log(db.prepare('SELECT body FROM project_state WHERE id=1').get()!.body);
    } finally { db.close(); }
  } else throw Error('Unsupported test operation');
} finally { lock?.close(); }
