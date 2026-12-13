import fs, { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { availableDocumentPath, commitDocument, documentHash, documentPath, hasPendingDocumentChange, readDocument, readLegacyDiscoveryExclusions, recoverDocument, requireSettledDocumentChange, suppressLegacyDiscovery, type DocumentChange } from '../../../src/core/project-documents.js';
import type { ProjectState } from '../../../src/core/model.js';
import type { ManagementState } from '../../../src/shared/project-items.js';
import { scanProjectDocuments } from '../../../src/core/document-discovery.js';

const [mode, root] = process.argv.slice(2);
if (!root) throw Error('A controlled fixture directory is required');
const attempt = (action: () => unknown) => { try { return { result: action() }; } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; } };
const documentFiles = (root: string) => {
  const files: Record<string, string> = {};
  const visit = (directory: string) => { if (!existsSync(join(root, directory))) return; for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) { const path = `${directory}/${entry.name}`; if (entry.isDirectory()) visit(path); else files[path] = readFileSync(join(root, path), 'utf8'); } };
  visit('docs'); return files;
};
const transactionFiles = (root: string) => readdirSync(join(root, '.mixcat/state')).filter(name => /^document-(transaction|pending)/.test(name)).map(name => name.replace(/^(document-transaction-)[a-f0-9-]{36}/, '$1<id>')).sort();
if (mode === 'basics') {
  mkdirSync(join(root, 'docs/nested'), { recursive: true });
  mkdirSync(join(root, 'docs/node_modules'), { recursive: true });
  mkdirSync(join(root, 'docs/.git'), { recursive: true });
  for (const [path, body] of [['docs/Example.md', '# 资料\r\n🐱'], ['docs/Example.markdown', 'other'], ['docs/nested/第二.md', 'second'], ['docs/node_modules/skip.md', 'ignored'], ['docs/.git/skip.md', 'ignored'], ['README.md', 'outside scan']] as const) writeFileSync(join(root, path), body);
  writeFileSync(join(root, 'docs/bom.md'), Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x61]));
  writeFileSync(join(root, 'docs/invalid.md'), Buffer.from([0xff]));
  writeFileSync(join(root, 'docs/large.md'), 'x'.repeat(262145));
  writeFileSync(join(root, 'docs/linked.md'), 'linked'); linkSync(join(root, 'docs/linked.md'), join(root, 'docs/linked-copy.md'));
  for (const name of readdirSync(join(root, 'docs'))) if (!['nested', 'node_modules', '.git'].includes(name)) utimesSync(join(root, 'docs', name), new Date('2024-01-02T03:04:05.000Z'), new Date('2024-01-02T03:04:05.000Z'));
  writeFileSync(join(root, 'docs/precise.md'), 'fractional mtime');
  utimesSync(join(root, 'docs/precise.md'), 1704164645.1236, 1704164645.1236);
  const paths = ['docs/Example.md', 'docs\\nested\\new.MARKDOWN', '../outside.md', '/absolute.md', 'C:relative.md', 'docs/.runtime/a.md', 'docs/CON.md', 'docs/lpt¹.md', 'docs/trailing .md', 'docs/no.txt', '', 'docs//empty.md', 'docs/linked.md'];
  const titles = [['Example', [], null], ['CON', [], null], ['  ...A:/B?  ', [], null], ['e\u0301', [], null], ['🐱'.repeat(200), [], null], ['   ', [], null], ['Example', ['docs/example 2.markdown'], 'docs/Example.md'], ['Second', [], 'docs/nested/第二.md']] as const;
  process.stdout.write(JSON.stringify({
    paths: paths.map(path => ({ path, ...attempt(() => documentPath(root, path).path) })),
    names: titles.map(([title, claimed, current]) => ({ title, claimed, current, ...attempt(() => availableDocumentPath(root, title, [...claimed], current ?? undefined).path) })),
    reads: ['docs/Example.md', 'docs/bom.md', 'docs/precise.md', 'docs/invalid.md', 'docs/large.md', 'docs/linked.md', 'docs/missing.md'].map(path => ({ path, ...attempt(() => readDocument(root, path)) })),
    hash: documentHash('abc'), scan: scanProjectDocuments(root),
  }));
} else if (mode === 'commits') {
  const rustRoot = join(root, 'rust'), tsRoot = join(root, 'typescript');
  for (const path of [rustRoot, tsRoot]) mkdirSync(join(path, '.mixcat/state'), { recursive: true });
  const initial = { project: { id: 'document-project' }, management: { revision: 0, items: [], receipts: [] } };
  const state = structuredClone(initial) as unknown as ProjectState;
  const files = () => {
    const result: Record<string, string> = {};
    const visit = (directory: string) => { if (!existsSync(join(tsRoot, directory))) return; for (const entry of readdirSync(join(tsRoot, directory), { withFileTypes: true })) { const path = `${directory}/${entry.name}`; if (entry.isDirectory()) visit(path); else result[path] = readDocument(tsRoot, path).body; } };
    visit('docs'); return result;
  };
  const specifications = [
    { operation: 'create_empty', path: 'docs/new.md', target: 'docs/new.md', body: '' },
    { operation: 'write', path: 'docs/new.md', target: 'docs/new.md', body: 'body\r\n🐱' },
    { operation: 'edit_move', path: 'docs/new.md', target: 'docs/Name.md', body: 'body\r\n🐱' },
    { operation: 'edit_move', path: 'docs/Name.md', target: 'docs/name.md', body: 'changed body' },
    { operation: 'move', path: 'docs/name.md', target: 'docs/deep/moved.markdown', body: 'changed body' },
    { operation: 'write', path: 'docs/deep/moved.markdown', target: 'docs/deep/moved.markdown', body: 'must roll back', fail: true },
    { operation: 'delete', path: 'docs/deep/moved.markdown', target: 'docs/deep/moved.markdown', body: '', fail: true },
    { operation: 'write', path: 'docs/deep/moved.markdown', target: 'docs/deep/moved.markdown', body: 'changed body' },
    { operation: 'delete', path: 'docs/deep/moved.markdown', target: 'docs/deep/moved.markdown', body: '' },
    { operation: 'create_empty', path: 'docs/new.md', target: 'docs/new.md', body: '', external: 'independent' },
  ] as const;
  const steps = [];
  for (const [index, specification] of specifications.entries()) {
    const { fail = false, external, ...input } = specification as typeof specification & { fail?: boolean; external?: string };
    const before = state.management?.items.find(item => item.id === 'document-item');
    const change = { ...input, before: before && !before.deletedAt ? { hash: before.fileHash } : null } as DocumentChange;
    const next = structuredClone(state.management!); next.revision++;
    const item = { id: 'document-item', kind: 'document', path: input.target, fileHash: input.operation === 'delete' ? null : documentHash(input.body), ...(input.operation === 'delete' ? { deletedAt: '2026-12-13T00:00:00.000Z' } : {}) };
    next.items = [item as unknown as ManagementState['items'][number]];
    next.receipts.push({ key: `user::step-${index}`, receipt: { itemId: 'document-item' } } as ManagementState['receipts'][number]);
    if (external !== undefined) writeFileSync(join(tsRoot, input.target), external);
    let error: string | null = null;
    try { commitDocument(tsRoot, state, next, 'document-item', change, () => { if (fail) throw Error('injected commit failure'); state.management = next; }); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    steps.push({ change, next, fail, external: external ?? null, error, files: files(), pending: hasPendingDocumentChange(tsRoot), state: structuredClone(state) });
  }
  process.stdout.write(JSON.stringify({ rustRoot, initial, steps }));
} else if (mode === 'crash') {
  const [operation, phase] = process.argv.slice(4);
  mkdirSync(join(root, '.mixcat/state'), { recursive: true }); mkdirSync(join(root, 'docs'), { recursive: true });
  const creating = operation === 'create_empty', deleting = operation === 'delete';
  const source = creating ? 'docs/created.md' : 'docs/source.md', target = ['move', 'edit_move'].includes(operation) ? 'docs/Renamed.md' : source;
  const before = creating ? null : { hash: documentHash('original') };
  if (!creating) writeFileSync(join(root, source), 'original');
  const state = { project: { id: 'recovery-project' }, management: { revision: 1, receipts: [], items: creating ? [] : [{ id: 'document-item', kind: 'document', path: source, fileHash: before!.hash }] } } as unknown as ProjectState;
  const next = { revision: 2, receipts: [{ key: 'user::crash', receipt: { itemId: 'document-item' } }], items: [{ id: 'document-item', kind: 'document', path: target, fileHash: deleting ? null : documentHash(creating ? '' : operation === 'move' ? 'original' : 'updated'), ...(deleting ? { deletedAt: '2026-12-13T00:00:00.000Z' } : {}) }] } as unknown as ManagementState;
  const change = { path: source, target, before, body: creating || deleting ? '' : operation === 'move' ? 'original' : 'updated', operation } as DocumentChange;
  writeFileSync(join(root, '.mixcat/state/oracle-state.json'), JSON.stringify(state));
  if (phase === 'before-publish') { fs.linkSync = (() => { process.exit(37); }) as typeof fs.linkSync; syncBuiltinESMExports(); }
  commitDocument(root, state, next, 'document-item', change, () => { if (phase.startsWith('committed')) { state.management = next; writeFileSync(join(root, '.mixcat/state/oracle-state.json'), JSON.stringify(state)); } process.exit(37); });
  throw Error('Crash boundary was not reached');
} else if (mode === 'recoveries') {
  const cases = [];
  const specifications = [
    ['create_empty', 'uncommitted'], ['write', 'uncommitted'], ['move', 'uncommitted'], ['edit_move', 'uncommitted'], ['delete', 'uncommitted'],
    ['create_empty', 'committed'], ['write', 'committed'], ['move', 'committed'], ['delete', 'committed'],
    ['create_empty', 'before-publish'], ['write', 'external-edit'], ['move', 'external-edit'],
    ['write', 'committed-blocked'], ['delete', 'committed-blocked'], ['write', 'malformed-id'], ['write', 'stale-update'],
  ];
  for (const [index, [operation, phase]] of specifications.entries()) {
    const roots = [join(root, `${index}-typescript`), join(root, `${index}-rust`)];
    for (const directory of roots) {
      const child = spawnSync(process.execPath, ['--import', 'tsx', 'native/engine/tests/document-oracle.ts', 'crash', directory, operation, phase], { cwd: process.cwd(), env: process.env, encoding: 'utf8' });
      if (child.status !== 37) throw Error(`Crash failed: ${child.status}: ${child.stderr}`);
      if (phase === 'before-publish') writeFileSync(join(directory, 'docs/created.md'), '');
      if (phase === 'external-edit') writeFileSync(join(directory, operation === 'move' ? 'docs/Renamed.md' : 'docs/source.md'), 'external edit');
      if (phase === 'committed-blocked') { const original = readdirSync(join(directory, '.mixcat/state')).find(name => /^document-transaction-.*-original\.md$/.test(name))!; linkSync(join(directory,'.mixcat/state',original),join(directory,'.mixcat/state/cleanup-blocker.md')); }
      if (phase === 'malformed-id') { const path=join(directory,'.mixcat/state/document-transaction.json');const transaction=JSON.parse(readFileSync(path,'utf8'));transaction.id='../unsafe';writeFileSync(path,JSON.stringify(transaction)); }
      if (phase === 'stale-update') writeFileSync(join(directory,'.mixcat/state/document-transaction.tmp'),'incomplete metadata');
    }
    const [tsRoot, rustRoot] = roots, state = JSON.parse(readFileSync(join(tsRoot, '.mixcat/state/oracle-state.json'), 'utf8')) as ProjectState;
    recoverDocument(tsRoot, state);
    const settled = attempt(() => { requireSettledDocumentChange(tsRoot, state, 'user::crash'); return true; });
    const otherSettled = attempt(() => { requireSettledDocumentChange(tsRoot, state, 'user::another-request'); return true; });
    const result = { operation, phase, rustRoot, state, settled, otherSettled, files: documentFiles(tsRoot), pending: hasPendingDocumentChange(tsRoot), transactions: transactionFiles(tsRoot) };
    if(phase==='committed-blocked'){unlinkSync(join(tsRoot,'.mixcat/state/cleanup-blocker.md'));recoverDocument(tsRoot,state);cases.push({...result,afterCleanup:{pending:hasPendingDocumentChange(tsRoot),transactions:transactionFiles(tsRoot)}});}
    else cases.push(result);
  }
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'legacy') {
  const snapshot = (directory: string) => {
    const hidden: Record<string,string> = {};
    for (const name of readdirSync(join(directory, '.mixcat/state'))) if (name.endsWith('.md')) hidden[`state/${name}`] = readFileSync(join(directory,'.mixcat/state',name),'utf8');
    for (const name of readdirSync(join(directory,'.mixcat/document-trash'))) hidden[`trash/${name}`] = readFileSync(join(directory,'.mixcat/document-trash',name),'utf8');
    const archives = readdirSync(join(directory,'.mixcat/state')).filter(name => /^document-legacy-[a-f0-9-]{36}\.json$/.test(name));
    const journal = existsSync(join(directory,'.mixcat/state/document-pending.json')) ? readFileSync(join(directory,'.mixcat/state/document-pending.json'),'utf8') : archives.map(name => readFileSync(join(directory,'.mixcat/state',name),'utf8'))[0];
    return { files: documentFiles(directory), hidden, archived: archives.length, journal, pending: hasPendingDocumentChange(directory) };
  };
  const cases = [];
  for (const [index, scenario] of ['write','later-write','legacy-move-flag','ambiguous-create','identified-create','move','changed-move','title-rename','edit-rename','trash','restore','malformed','wrong-project','wrong-revision','committed'].entries()) {
    const roots = [join(root,`${index}-typescript`),join(root,`${index}-rust`)]; let state: ProjectState | undefined;
    for (const directory of roots) {
      mkdirSync(join(directory,'.mixcat/state'),{recursive:true}); mkdirSync(join(directory,'.mixcat/document-trash'),{recursive:true}); mkdirSync(join(directory,'docs'),{recursive:true});
      const creating = scenario.endsWith('create'), operation = scenario === 'identified-create' ? 'create_empty' : scenario === 'trash' || scenario === 'restore' || scenario === 'move' || scenario === 'changed-move' ? scenario === 'changed-move' ? 'move' : scenario : scenario.endsWith('rename') ? 'edit_move' : 'write';
      const path = 'docs/source.md', target = operation === 'move' || operation === 'edit_move' ? 'docs/target.md' : path;
      const original = 'committed body', body = creating ? '' : operation === 'write' || scenario === 'edit-rename' ? 'uncommitted body' : original;
      const item = { id:'document-item',kind:'document',path,fileHash:documentHash(original),...(scenario === 'restore' ? {deletedAt:'2026-12-12T00:00:00.000Z'} : {}) };
      state = {project:{id:'legacy-project'},management:{revision:scenario === 'wrong-revision'?3:1,items:creating?[]:[item],receipts:scenario === 'committed'?[{key:'user::legacy',receipt:{itemId:item.id}}]:[]}} as unknown as ProjectState;
      const next = {revision:2,items:[{...item,path:target}],receipts:[{key:'user::legacy',receipt:{itemId:item.id}}]};
      const change: Record<string,unknown> = {operation,path,target,before:creating?null:{body:original,hash:documentHash(original)},body};
      if (scenario === 'legacy-move-flag') { delete change.operation; change.move=false; }
      const entry: Record<string,unknown> = {id:'legacy-recovery',projectId:scenario === 'wrong-project'?'other-project':'legacy-project',baseRevision:1,next,itemId:item.id,change};
      if (operation === 'trash') writeFileSync(join(directory,'.mixcat/document-trash/document-item.md'),original);
      else if (operation === 'restore') writeFileSync(join(directory,path),original);
      else if (operation === 'move') writeFileSync(join(directory,target),scenario === 'changed-move'?'external edit':original);
      else if (operation === 'edit_move') {
        const originalPath=join(directory,'.mixcat/state/document-legacy-recovery-original.md'); writeFileSync(originalPath,original);
        if (scenario === 'title-rename') linkSync(originalPath,join(directory,target));
        else { writeFileSync(join(directory,'.mixcat/state/document-legacy-recovery-staged.md'),body); linkSync(join(directory,'.mixcat/state/document-legacy-recovery-staged.md'),join(directory,target)); }
        const stat=lstatSync(join(directory,target),{bigint:true}); entry.published={device:String(stat.dev),inode:String(stat.ino)};
      } else writeFileSync(join(directory,path),scenario === 'later-write'?'external edit':body);
      if (scenario === 'identified-create') { const stat=lstatSync(join(directory,path),{bigint:true}); entry.published={device:String(stat.dev),inode:String(stat.ino)}; }
      writeFileSync(join(directory,'.mixcat/document-trash/earlier.md'),'earlier hidden data');
      writeFileSync(join(directory,'.mixcat/state/document-pending.json'),scenario === 'malformed'?' {"id":"truncated':JSON.stringify(entry));
    }
    const [tsRoot,rustRoot]=roots; recoverDocument(tsRoot,state!);
    const settled=attempt(()=>{requireSettledDocumentChange(tsRoot,state!,'user::legacy');return true;});
    const exclusions=readLegacyDiscoveryExclusions(tsRoot);
    let suppression: unknown = null;
    if (scenario === 'ambiguous-create') {
      const before=suppressLegacyDiscovery(tsRoot,'docs/source.md',documentHash(''),exclusions);
      writeFileSync(join(tsRoot,'docs/source.md'),'later content');
      const after=suppressLegacyDiscovery(tsRoot,'docs/source.md',documentHash('later content'),exclusions);
      writeFileSync(join(tsRoot,'docs/source.md'),''); suppression={before,after};
    }
    cases.push({scenario,rustRoot,state,settled,suppression,...snapshot(tsRoot)});
  }
  process.stdout.write(JSON.stringify(cases));
} else if (mode === 'scan-existing') {
  process.stdout.write(JSON.stringify(scanProjectDocuments(root)));
} else if (mode === 'scan-boundaries') {
  const cases=[];
  for(const scenario of ['missing','broken-root-link','root-link','depth','markdown-limit','entry-limit','warning-limit']) {
    const directory=join(root,scenario);mkdirSync(directory,{recursive:true});
    if(scenario==='broken-root-link'||scenario==='root-link') {
      const destination=join(directory,'private');if(scenario==='root-link'){mkdirSync(destination);writeFileSync(join(destination,'unread.md'),'private');}
      symlinkSync(destination,join(directory,'docs'),'junction');
    } else if(scenario!=='missing') {
      mkdirSync(join(directory,'docs'));
      if(scenario==='depth'||scenario==='warning-limit') {
        const count=scenario==='depth'?1:105;
        for(let index=0;index<count;index++){const target=join(directory,'docs',String(index).padStart(3,'0'),...Array<string>(16).fill('nested'));mkdirSync(target,{recursive:true});writeFileSync(join(target,'beyond.md'),'beyond');}
      } else {
        const count=scenario==='markdown-limit'?1001:5000;
        for(let index=0;index<count;index++)writeFileSync(join(directory,'docs',`${String(index).padStart(4,'0')}.${scenario==='markdown-limit'?'md':'txt'}`),'');
      }
    }
    cases.push({scenario,root:directory,scan:scanProjectDocuments(directory)});
  }
  process.stdout.write(JSON.stringify(cases));
} else throw Error(`Unknown document oracle mode: ${mode}`);
