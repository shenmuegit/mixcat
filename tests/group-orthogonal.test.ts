import assert from 'node:assert/strict';
import test from 'node:test';
import { arrangeWorkflow } from '../src/shared/workflow-layout.js';
import { anchorPoint } from '../src/shared/edge-geometry.js';
import { projectEdgeBounds } from '../src/shared/group-geometry.js';
import { groupedCycleFixture } from './grouped-cycle-fixture.js';

const { nodes, edges, groups, viewport } = groupedCycleFixture();
const measured = nodes.map(node => ({ ...node, measured: { width: 215, height: 132 } }));

test('grouped legacy cycles produce orthogonal routes attached to their actual endpoints', async () => {
  const plan = await arrangeWorkflow(measured, edges, {}, viewport, groups);
  assert.deepEqual(new Set(plan.positions.map(item => item.nodeId)), new Set(nodes.map(node => node.id)));
  assert.deepEqual(new Set(plan.edgeLayouts.map(item => item.edgeId)), new Set(edges.map(edge => edge.id)));
  const placed = measured.map(node => ({ ...node, position: plan.positions.find(item => item.nodeId === node.id)!.position }));
  const layouts = Object.fromEntries(plan.edgeLayouts.map(item => [item.edgeId, item.layout]));
  for (const edge of edges) {
    const layout = layouts[edge.id], points = layout.route!.points;
    for (let index = 1; index < points.length; index++) assert(Math.abs(points[index].x - points[index - 1].x) <= .01 || Math.abs(points[index].y - points[index - 1].y) <= .01, `Diagonal ${edge.id}: ${JSON.stringify(points)}`);
    const bounds = projectEdgeBounds(edge, groups, placed, edges, layouts)!;
    for (const [actual, expected] of [[points[0], anchorPoint(bounds.source, layout.source!)], [points.at(-1)!, anchorPoint(bounds.target, layout.target!)]]) assert(Math.abs(actual.x - expected.x) <= .01 && Math.abs(actual.y - expected.y) <= .01, `Detached ${edge.id}`);
  }
});
