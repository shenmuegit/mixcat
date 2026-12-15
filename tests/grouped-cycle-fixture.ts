import { createWebProductTemplate } from './web-template-fixture.js';


export function groupedCycleFixture() {
  const nodes = createWebProductTemplate().nodes.filter(node => node.id !== 'design-test');
  const pairs = [['requirements', 'architect'], ['backend', 'frontend'], ['frontend', 'test'], ['test', 'backend'], ['architect', 'backend'], ['architect', 'frontend'], ['backend', 'architect'], ['frontend', 'architect']];
  return { nodes, edges: pairs.map(([sourceNodeId, targetNodeId]) => ({ id: `${sourceNodeId}-${targetNodeId}`, sourceNodeId, targetNodeId, condition: 'Existing workflow connection', revision: 1 })),
    groups: [{ id: 'definition', name: '产品定义', nodeIds: ['product', 'requirements', 'design'], coordinatorNodeId: 'product', revision: 1 }], viewport: { width: 800, height: 800 } };
}
