import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebProductTemplate } from './web-template-fixture.js';
const webTools = ['get_project_context', 'handoff', 'complete_task', 'update_workflow', 'send_message', 'get_delivery', 'read_history', 'request_review', 'get_review', 'search_project_items', 'get_project_item', 'update_project_item'];

test('product definition groups four independent conversations and exposes iterative routes through one architecture handoff', () => {
  const template = createWebProductTemplate();
  assert.deepEqual(template.groups, [{ id: 'product-definition', name: '产品定义', nodeIds: ['product', 'requirements', 'design', 'design-test'], coordinatorNodeId: 'product', revision: 1 }]);
  assert.equal(template.nodes.find(node => node.id === 'design-test')?.name, 'UI/UE 测试');
  assert.deepEqual(template.edges.map(edge => `${edge.sourceNodeId}->${edge.targetNodeId}`).sort(), [
    'product->requirements', 'requirements->product', 'requirements->design', 'design->requirements',
    'design->design-test', 'design-test->design', 'design->product', 'product->architect', 'architect->product',
    'architect->backend', 'architect->frontend', 'backend->architect', 'frontend->architect', 'backend->frontend',
    'frontend->test', 'test->frontend', 'test->backend', 'test->product',
  ].sort());
  template.groups[0].nodeIds.pop();
  assert.deepEqual(createWebProductTemplate().groups[0].nodeIds, ['product', 'requirements', 'design', 'design-test']);
});

test('architecture and backend have separate responsibilities and explicit technical collaboration routes', () => {
  const { nodes, edges } = createWebProductTemplate();
  const architect = nodes.find(node => node.id === 'architect');
  const backend = nodes.find(node => node.id === 'backend')!;
  assert.equal(architect?.name, '架构师');
  assert.equal(backend.name, '后端开发');
  assert.match(architect!.instructions, /architecture\.md.*接口契约.*主要维护者/);
  assert.match(backend.instructions, /依据架构师.*接口契约/);
  assert.doesNotMatch(backend.instructions, /牵头技术架构|architecture\.md.*主要维护者/);
  assert.deepEqual(edges.filter(edge => edge.sourceNodeId === 'architect').map(edge => edge.targetNodeId), ['product', 'backend', 'frontend']);
  for (const [source, target] of [['product', 'architect'], ['backend', 'architect'], ['frontend', 'architect']])
    assert.ok(edges.some(edge => edge.sourceNodeId === source && edge.targetNodeId === target));
  assert.ok(!edges.some(edge => edge.sourceNodeId === 'requirements' && edge.targetNodeId === 'backend'));
});

test('Web template has eight independent roles, free results and ordinary message routes', () => {
  const { nodes, edges } = createWebProductTemplate();
  assert.deepEqual(nodes.map(node => node.id), ['product', 'requirements', 'design', 'frontend', 'backend', 'test', 'architect', 'design-test']);
  for (const node of nodes) {
    assert.equal(node.revision, 1); assert.equal(node.planId, 'mvp-001');
    assert.deepEqual(node.resultSchema, {}); assert.equal(node.model, null);
    assert.deepEqual(node.tools, webTools);
    assert.match(node.instructions, /出边动态生成的 edge_ 工具/); assert.match(node.instructions, /reply_to/);
    assert.match(node.instructions, /原生/); assert.match(node.instructions, /维护者/);
  }
  for (const id of ['frontend', 'backend', 'test']) {
    const role = nodes.find(node => node.id === id)!;
    assert.match(role.instructions, /Ponytail.*full/); assert.match(role.instructions, /GitNexus/);
  }
  assert.deepEqual(Object.fromEntries(nodes.map(node => [node.id, edges.filter(edge => edge.sourceNodeId === node.id).map(edge => edge.targetNodeId)])), {
    product: ['requirements', 'architect'], requirements: ['product', 'design'], design: ['requirements', 'design-test', 'product'], frontend: ['architect', 'test'], backend: ['architect', 'frontend'], test: ['frontend', 'backend', 'product'], architect: ['product', 'backend', 'frontend'], 'design-test': ['design'],
  });
  assert.equal(new Set(edges.map(edge => edge.id)).size, edges.length);
  assert.ok(edges.every(edge => edge.revision === 1 && edge.condition.trim() && nodes.some(node => node.id === edge.sourceNodeId) && nodes.some(node => node.id === edge.targetNodeId)));
  nodes[0].tools.pop();
  assert.deepEqual(createWebProductTemplate().nodes[0].tools, webTools);
});

test('product definition guidance preserves independent reports, fixed attachments and human decisions', () => {
  const roles = Object.fromEntries(createWebProductTemplate().nodes.map(node => [node.id, node]));
  assert.match(roles.product.instructions, /统一.*架构师/);
  assert.match(roles.product.instructions, /测试.*原始.*核对编号/);
  assert.match(roles.requirements.instructions, /反复.*产品经理/);
  assert.match(roles.design.instructions, /需求.*缺口.*需求分析/);
  assert.match(roles['design-test'].instructions, /静态.*可操作原型/);
  assert.match(roles['design-test'].instructions, /位置.*依据.*影响.*复查/);
  assert.match(roles.architect.instructions, /产品经理.*统一/);
  for (const role of Object.values(roles)) {
    assert.match(role.instructions, /work_context.*observed.*观察/);
    assert.match(role.instructions, /附件快照/);
    assert.match(role.instructions, /提问成功.*受理.*不代表用户已回答/);
    assert.match(role.instructions, /等待用户回答/);
  }
});
