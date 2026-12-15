import { mkdirSync, linkSync, writeFileSync, readdirSync, symlinkSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

export function prepareDocuments(root) {
  mkdirSync(join(root, 'docs/nested'), { recursive: true });
  mkdirSync(join(root, 'docs/node_modules'), { recursive: true });
  mkdirSync(join(root, 'docs/.git'), { recursive: true });
  for (const [path, body] of [['docs/Example.md', '# 资料\r\n🐱'], ['docs/Example.markdown', 'other'], ['docs/nested/第二.md', 'second'], ['docs/node_modules/skip.md', 'ignored'], ['docs/.git/skip.md', 'ignored'], ['README.md', 'outside scan']]) writeFileSync(join(root, path), body);
  writeFileSync(join(root, 'docs/bom.md'), Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x61]));
  writeFileSync(join(root, 'docs/invalid.md'), Buffer.from([0xff]));
  writeFileSync(join(root, 'docs/large.md'), 'x'.repeat(262145));
  writeFileSync(join(root, 'docs/linked.md'), 'linked'); linkSync(join(root, 'docs/linked.md'), join(root, 'docs/linked-copy.md'));
  for (const name of readdirSync(join(root, 'docs'))) if (!['nested', 'node_modules', '.git'].includes(name)) utimesSync(join(root, 'docs', name), new Date('2024-01-02T03:04:05.000Z'), new Date('2024-01-02T03:04:05.000Z'));
  writeFileSync(join(root, 'docs/precise.md'), 'fractional mtime');
  utimesSync(join(root, 'docs/precise.md'), 1704164645.1236, 1704164645.1236);
}

export function createScanBoundaries(root) {
  for(const scenario of ['missing','broken-root-link','root-link','depth','markdown-limit','entry-limit','warning-limit']) {
    const directory=join(root,scenario);mkdirSync(directory,{recursive:true});
    if(scenario==='broken-root-link'||scenario==='root-link') {
      const destination=join(directory,'private');if(scenario==='root-link'){mkdirSync(destination);writeFileSync(join(destination,'unread.md'),'private');}
      symlinkSync(destination,join(directory,'docs'),'junction');
    } else if(scenario!=='missing') {
      mkdirSync(join(directory,'docs'));
      if(scenario==='depth'||scenario==='warning-limit') {
        const count=scenario==='depth'?1:105;
        for(let index=0;index<count;index++){const target=join(directory,'docs',String(index).padStart(3,'0'),...Array(16).fill('nested'));mkdirSync(target,{recursive:true});writeFileSync(join(target,'beyond.md'),'beyond');}
      } else {
        const count=scenario==='markdown-limit'?1001:5000;
        for(let index=0;index<count;index++)writeFileSync(join(directory,'docs',`${String(index).padStart(4,'0')}.${scenario==='markdown-limit'?'md':'txt'}`),'');
      }
    }
  }
}
