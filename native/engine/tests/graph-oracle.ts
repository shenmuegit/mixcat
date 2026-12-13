import { mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { WorkflowEngine } from '../../../src/core/engine.js';
import { ProjectStore } from '../../../src/core/store.js';
import { projectDirectory } from '../../../src/core/paths.js';
import { accountFixture } from '../../../tests/account-fixture.js';

const repo = resolve(import.meta.dirname, '../../..');
const base = projectDirectory(repo, '.runtime', 'migration-task1', 'graph-oracle');
const root = mkdtempSync(join(base, 'graph-'));
const engine = new WorkflowEngine({ workbenchRoot: root, executable: 'unused', accountFactory: accountFixture().factory });
const read = () => {
  const store = new ProjectStore(root);
  try { return store.read()!; } finally { store.close(); }
};
const project = (state: ReturnType<typeof read>) => Object.fromEntries(['nodes', 'edges', 'groups', 'edgeLayouts', 'archivedNodes', 'tasks', 'conversation', 'pauseSnapshot'].filter(key => Object.hasOwn(state, key)).map(key => [key, state[key as keyof typeof state]]));
try {
  await engine.init();
  const created = await engine.command({ type: 'create_project', root, name: 'Graph oracle', goal: 'Compare graph edits' });
  const projectId = created.snapshot.selected!.project.id;
  const initial = read();
  const node = initial.nodes.find(node => node.id === 'implement')!;
  const edge = { id: 'condition', sourceNodeId: 'plan', targetNodeId: 'implement', condition: '目标已确认', revision: 0 };
  const group = { id: 'definition', name: ' 产品定义 ', nodeIds: ['plan', 'implement'], coordinatorNodeId: 'plan', revision: 0 };
  const route = { source: { side: 'right', offset: .5 }, target: { side: 'left', offset: .5 }, route: { points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }], label: { x: 40, y: 0 } } };
  const commands: any[] = [
    { type: 'save_node', node: { ...node, name: 'Boolean array revision', revision: [true] } },
    { type: 'save_node', node: { ...node, name: ' 新实现职责 ', revision: '0x1', tools: ['get_project_context', 'send_message', 'send_message'], resultSchema: { type: 'string' } } },
    { type: 'save_edge', edge },
    { type: 'save_edge', edge },
    { type: 'save_group', group },
    { type: 'save_group', group: { ...group, id: 'overlap' } },
    { type: 'move_node', nodeId: 'implement', position: { x: 90, y: 100 } },
    { type: 'save_edge_layout', edgeId: 'condition', layout: { revision: 0, ...route } },
    { type: 'move_nodes', positions: ['plan', 'implement', 'review'].map((nodeId, i) => ({ nodeId, position: { x: 100 + i * 300, y: 80 } })), edgeLayouts: [{ edgeId: 'condition', edgeRevision: 1, layout: { revision: 1, ...route } }] },
    { type: 'delete_group', groupId: 'definition', revision: 0 },
    { type: 'delete_group', groupId: 'definition', revision: 1 },
    { type: 'delete_edge', edgeId: 'condition' },
    { type: 'delete_node', nodeId: 'review' },
    { type: 'save_node', node: initial.nodes.find(node => node.id === 'review') },
    { type: 'save_node', node: { ...node, id: 'unicode', revision: 0, name: '🐱'.repeat(41) } },
  ];
  const steps = [];
  for (const command of commands) {
    let ok = true, error: string | null = null;
    try { await engine.command({ ...command, projectId }); }
    catch (cause) { ok = false; error = cause instanceof Error ? cause.message : String(cause); }
    steps.push({ command, ok, error, state: project(read()) });
  }
  process.stdout.write(JSON.stringify({ initial, steps }));
} finally { await engine.close(); }
