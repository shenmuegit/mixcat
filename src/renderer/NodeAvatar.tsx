import type { NodeView } from '../shared/types';

export type NodeIdentityRecord = Pick<NodeView, 'id' | 'name'> & { archived?: boolean };

const shapes = ['round', 'rounded', 'cut'] as const;

function nodeShape(nodeId: string) {
  let hash = 0;
  for (const letter of nodeId) hash = (Math.imul(31, hash) + letter.codePointAt(0)!) >>> 0;
  return shapes[hash % shapes.length];
}

export function NodeAvatar({ name, nodeId, detail, accent, className }: {
  name: string; nodeId?: string; detail?: boolean; accent?: boolean; className?: string;
}) {
  return <span className={className ? `node-avatar ${className}` : 'node-avatar'} aria-hidden="true"
    data-shape={nodeId ? nodeShape(nodeId) : 'round'} data-size={detail ? 'detail' : undefined}
    data-accent={nodeId || accent ? '' : undefined}>{Array.from(name.trim())[0] ?? '·'}</span>;
}

function nodeName(node: NodeIdentityRecord) {
  return node.archived ? node.name.replace(/（已移除）$/, '') : node.name;
}

export function nodeSourceIdentifier(nodes: readonly NodeIdentityRecord[], nodeId: string | undefined, displayedName: string) {
  if (!nodeId) return;
  const node = nodes.find(candidate => candidate.id === nodeId);
  if (!node) return nodeId;
  const name = nodeName(node);
  if ((displayedName !== node.name && displayedName !== name) ||
    nodes.some(candidate => candidate.id !== nodeId && nodeName(candidate) === name)) return nodeId;
}

export function NodeSource({ nodes, nodeId, fallback }: {
  nodes: readonly NodeIdentityRecord[]; nodeId?: string; fallback: string;
}) {
  const name = nodes.find(node => node.id === nodeId)?.name ?? fallback;
  const identifier = nodeSourceIdentifier(nodes, nodeId, name);
  return <span className="node-source">
    <NodeAvatar name={name} nodeId={nodeId} />
    <span className="node-source-label">{name}{identifier && <span className="node-source-id">{identifier}</span>}</span>
  </span>;
}
