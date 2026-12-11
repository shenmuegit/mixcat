import { ProjectStore } from '../../../src/core/store.js';

const [operation,root,value] = process.argv.slice(2);
const store = new ProjectStore(root);
try {
  if (operation === 'hold') {
    store.claim();
    process.stdout.write('owned\n');
    await new Promise<void>(resolve => { process.stdin.once('end',resolve); process.stdin.resume(); });
  } else if (operation === 'claim') {
    store.claim();
    process.stdout.write('owned\n');
  } else if (operation === 'read' || operation === 'claim-read') {
    if (operation === 'claim-read') store.claim();
    const state=store.read();
    process.stdout.write(JSON.stringify(state)+'\n');
  } else if (operation === 'save') {
    const state=store.read({recover:false})!;
    state.project.name=value;
    store.save(state);
  } else {
    throw Error('Unknown store fixture operation');
  }
} catch(error) {
  process.stderr.write(String(error instanceof Error?error.message:error)+'\n');
  process.exitCode=1;
} finally {
  store.close();
}
