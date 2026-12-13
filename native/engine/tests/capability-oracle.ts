import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureSelectedPlugins } from '../../../src/core/catalog.js';
import { executionProvenance } from '../../../src/core/provenance.js';
import { WorkflowEngine } from '../../../src/core/engine.js';
import { accountFixture } from '../../../tests/account-fixture.js';

// All RPCs and credentials are controlled fixture data; no native process starts.
const input = JSON.parse(readFileSync(0, 'utf8'));
process.env.MIXCAT_HOST_CODEX_HOME = join(input.root, 'empty-host');
let ok = true, error: string | undefined;
if (input.mode === 'inputs') {
  try {
    await ensureSelectedPlugins({ rpc: async () => ({ marketplaces: [{ plugins: input.installed }], marketplaceLoadErrors: [] }) } as any, input.root, input.node.plugins ?? []);
  } catch (cause) { ok = false; error = cause instanceof Error ? cause.message : String(cause); }
  process.stdout.write(JSON.stringify({ ok, error, provenance: executionProvenance(input.root, input.node) }));
} else {
  const writes: unknown[] = [];
  let trusted = false;
  const client = {
    async connect() {}, async close() {}, async rpc(method: string, params: any) {
      if (method === 'hooks/list') return { data: [{ cwd: input.root, hooks: [{ ...input.hook, trustStatus: trusted ? (input.readbackStatus ?? 'trusted') : 'untrusted', currentHash: trusted ? (input.readbackHash ?? input.hook.currentHash) : input.hook.currentHash }], errors: [], warnings: [] }] };
      if (method === 'config/batchWrite') { writes.push(params); trusted = true; return { filePath: input.destination ?? join(input.root, '.mixcat', 'codex', 'config.toml') }; }
      if (method === 'skills/list') return { data: [{ skills: [], errors: [] }] };
      if (method === 'plugin/installed') return { marketplaces: [], marketplaceLoadErrors: [] };
      if (method === 'model/list' || method === 'mcpServerStatus/list') return { data: [], nextCursor: null };
      if (method === 'account/read') return { account: { type: 'chatgpt', email: 'fixture@example.invalid' } };
      if (method === 'account/login/start') return {};
      throw new Error(`Unexpected controlled RPC: ${method}`);
    },
  };
  const engine = new WorkflowEngine({ workbenchRoot: input.root, executable: 'controlled-fixture', accountFactory: accountFixture().factory, nativeFactory: () => client });
  let catalog: unknown;
  try {
    await engine.init();
    const created = await engine.command({ type: 'create_project', root: input.root, name: 'Capabilities oracle' });
    const reply = await engine.command({ ...input.command, type: 'trust_hooks', projectId: created.snapshot.selected!.project.id });
    catalog = reply.catalog;
  } catch (cause) { ok = false; error = cause instanceof Error ? cause.message : String(cause); }
  finally { await engine.close(); }
  process.stdout.write(JSON.stringify({ ok, error, writes, catalog }));
}
