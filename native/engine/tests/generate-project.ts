import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixturePath, record, seed } from './records.mjs';

const workbench = fixturePath(process.argv[2]);
const name = 'project-' + (process.argv[3] ?? 'current');
mkdirSync(workbench, { recursive: true });
seed(name, workbench);
const expected = record(name, workbench);
for (const project of expected.snapshot.projects) {
  if (project.unavailable) {
    project.id = 'unavailable-' + createHash('sha256').update(project.root.toLowerCase()).digest('hex').slice(0, 24);
  }
}
writeFileSync(join(workbench, 'expected.json'), JSON.stringify(expected), { flag: 'wx' });
