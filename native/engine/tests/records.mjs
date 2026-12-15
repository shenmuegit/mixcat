// Fixed responses and SQLite rows from the pre-cutover implementation.
// Commands under test always run against a fresh Rust engine or store.
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { insideProject } from '../../../scripts/paths.ts';

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const records = new URL('./records/', import.meta.url);

export function record(name, root = '') {
  if (!/^[a-z0-9-]+(?:\.seed)?$/.test(name)) throw Error('Invalid fixture name');
  const dir = resolve(root);
  const data = readFileSync(new URL(name + '.json', records), 'utf8');
  return JSON.parse(data, (_, value) => {
    if (value?.$repeat) return (value.prefix ?? '') + value.$repeat.repeat(value.length) + (value.suffix ?? '');
    if (typeof value !== 'string') return value;
    if (value.startsWith('.mixcat\\') || value.startsWith('$ROOT\\')) {
      return value.replaceAll('\\', sep);
    }
    // The historical artifact rows contain an escaped relative path within JSON.
    if (name.startsWith('comfy-process-') && name.endsWith('.seed')) {
      value = value.replace(/"relativePath":"\.mixcat\\\\[^"]+"/g,
        field => field.replaceAll('\\\\', JSON.stringify(sep).slice(1, -1)));
    }
    // Replace the serialized path without changing embedded Markdown and JSON escapes.
    if (value.includes('@ROOT@2@')) {
      const prefix = JSON.stringify(root + sep).slice(1, -1);
      return value.replaceAll('@ROOT@2@\\\\', () => prefix);
    }
    if (!value.includes('@ROOT@') && !value.includes('@DIR@')) return value;
    return value.replaceAll('\\', sep).replaceAll('@ROOT@', () => root).replaceAll('@DIR@', () => dir);
  });
}

export function fixturePath(root) {
  const dir = insideProject(checkout, resolve(root));
  if (!dir.startsWith(join(checkout, '.runtime') + sep) &&
      !dir.startsWith(join(checkout, 'native', 'engine', '.runtime') + sep)) {
    throw Error('Fixture must be inside a test directory');
  }
  return dir;
}

export function seed(name, root) {
  const dir = fixturePath(root);
  if (!existsSync(new URL(name + '.seed.json', records))) return;
  const links = [];
  for (const [file, data] of Object.entries(record(name + '.seed', dir))) {
    const path = insideProject(dir, join(dir, file));
    mkdirSync(dirname(path), { recursive: true });
    if (typeof data.link === 'string') {
      links.push([insideProject(dir, join(dir, data.link)), path]);
    } else if (Array.isArray(data)) {
      writeFileSync(path, '', { flag: 'wx' });
      const db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
      try {
        db.exec('PRAGMA journal_mode=WAL; BEGIN');
        for (const statement of data) db.exec(statement.replaceAll(JSON.stringify(dir).slice(1, -1),
          value => value.replaceAll("'", "''")));
        db.exec('COMMIT');
      } finally { db.close(); }
    } else {
      writeFileSync(path, data.base64 ? Buffer.from(data.base64, 'base64') : data, { flag: 'wx' });
    }
  }
  for (const [source, path] of links) linkSync(source, path);
}
