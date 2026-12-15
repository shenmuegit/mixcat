import { readFileSync } from 'node:fs';
import type { NodeDefinition, WorkflowEdge, WorkflowGroup } from '../src/shared/types.js';

// Use the shipped project definition so layout tests exercise the graph users receive.
export function createWebProductTemplate(): { nodes: NodeDefinition[]; edges: WorkflowEdge[]; groups: WorkflowGroup[] } {
  return JSON.parse(readFileSync('native/engine/project-templates.json', 'utf8'))['web-product'];
}
