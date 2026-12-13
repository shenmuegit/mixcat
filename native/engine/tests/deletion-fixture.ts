import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureProjectDirectory } from '../../../src/core/paths.js';
import { prepareProjectDeletion, stageProjectDeletion } from '../../../src/core/project-deletion.js';

const [input, mode, projectId] = process.argv.slice(2);
const fixture = ensureProjectDirectory(input ?? '');
const allowed = resolve(dirname(fileURLToPath(import.meta.url)), '../../../.runtime/verification/project-deletion-tests');
if (relative(allowed, dirname(fixture)) !== '' || !/^case-[a-f0-9]{32}$/.test(basename(fixture))
  || readFileSync(join(fixture, '.test-owner'), 'utf8') !== 'mixcat project-deletion fixture'
  || !['stage', 'defer'].includes(mode) || !projectId) throw new Error('Deletion fixture must be a new test-owned directory.');

const workbench = ensureProjectDirectory(join(fixture, 'workbench'));
const root = ensureProjectDirectory(join(fixture, 'project'));
const identity = lstatSync(root, { bigint: true });
const record = prepareProjectDeletion(workbench, { id: projectId, name: 'Selected project', root }, [], undefined,
  { device: identity.dev.toString(), inode: identity.ino.toString() });
if (mode === 'stage') stageProjectDeletion(record);
else writeFileSync(join(workbench, '.runtime/client/project-deletions', `${record.key}.json`), JSON.stringify({ ...record, waitForUnlock: true }));
process.stdout.write(JSON.stringify(record));
