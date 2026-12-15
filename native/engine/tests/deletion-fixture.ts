import { mkdirSync, renameSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureProjectDirectory } from '../../../scripts/paths.js';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const [input, mode, projectId] = process.argv.slice(2);
const fixture = ensureProjectDirectory(input ?? '');
const allowed = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.runtime/verification/project-deletion-tests');
if (relative(allowed, dirname(fixture)) !== '' || !/^case-[a-f0-9]{32}$/.test(basename(fixture))
  || readFileSync(join(fixture, '.test-owner'), 'utf8') !== 'mixcat project-deletion fixture'
  || !['stage', 'defer'].includes(mode) || !projectId) throw new Error('Deletion fixture must be a new test-owned directory.');

const workbench = ensureProjectDirectory(join(fixture, 'workbench'));
const root = ensureProjectDirectory(join(fixture, 'project'));
const identity = lstatSync(root, { bigint: true });
const db = new DatabaseSync(join(root, '.mixcat/state/workflow.sqlite'), { readOnly: true });
const row = db.prepare('SELECT schema_version,body FROM project_state WHERE id=1').get()!;
db.close();
const key = randomUUID();
const record = {
  key, project: { id: projectId, name: 'Selected project', root },
  device: String(identity.dev), inode: String(identity.ino),
  stateHash: createHash('sha256').update(String(row.schema_version) + ':' + row.body).digest('hex'),
  ...(mode === 'defer' ? { waitForUnlock: true } : {})
};
const saved = join(workbench, '.runtime/client/project-deletions');
mkdirSync(saved, { recursive: true });
writeFileSync(join(saved, key + '.json'), JSON.stringify(record), { flag: 'wx' });
writeFileSync(join(root, '.mixcat/state/project-deletion.lock'), key, { flag: 'wx' });
if (mode === 'stage') renameSync(root, join(fixture, '.mixcat-deleting-' + key));
console.log(JSON.stringify(record));
