import type { SessionView } from '../shared/types';

export type SessionIdentityRecord = Pick<SessionView, 'id' | 'name'> & { archived?: boolean };
export type NodeIdentityRecord = SessionIdentityRecord;

const shapes = ['round', 'rounded', 'cut'] as const;

function avatarShape(identityId: string) {
  let hash = 0;
  for (const letter of identityId) hash = (Math.imul(31, hash) + letter.codePointAt(0)!) >>> 0;
  return shapes[hash % shapes.length];
}

export function NodeAvatar({ name, sessionId, nodeId, detail, accent, className }: {
  name: string; sessionId?: string; nodeId?: string; detail?: boolean; accent?: boolean; className?: string;
}) {
  const id = sessionId ?? nodeId;
  return <span className={className ? `node-avatar ${className}` : 'node-avatar'} aria-hidden="true"
    data-shape={id ? avatarShape(id) : 'round'} data-size={detail ? 'detail' : undefined}
    data-accent={id || accent ? '' : undefined}>{Array.from(name.trim())[0] ?? '·'}</span>;
}

export const SessionAvatar = NodeAvatar;

function cleanName(record: SessionIdentityRecord) {
  return record.archived ? record.name.replace(/（已移除）$/, '') : record.name;
}

export function sessionSourceIdentifier(sessions: readonly SessionIdentityRecord[], sessionId: string | undefined, displayedName: string) {
  if (!sessionId) return;
  const session = sessions.find(candidate => candidate.id === sessionId);
  if (!session) return sessionId;
  const name = cleanName(session);
  if ((displayedName !== session.name && displayedName !== name) ||
    sessions.some(candidate => candidate.id !== sessionId && cleanName(candidate) === name)) return sessionId;
}

export const nodeSourceIdentifier = sessionSourceIdentifier;

export function SessionSource({ sessions, sessionId, fallback }: {
  sessions: readonly SessionIdentityRecord[]; sessionId?: string; fallback: string;
}) {
  const name = sessions.find(session => session.id === sessionId)?.name ?? fallback;
  const identifier = sessionSourceIdentifier(sessions, sessionId, name);
  return <span className="node-source">
    <NodeAvatar name={name} sessionId={sessionId} />
    <span className="node-source-label">{name}{identifier && <span className="node-source-id">{identifier}</span>}</span>
  </span>;
}

export function NodeSource({ sessions, nodes, sessionId, nodeId, fallback }: {
  sessions?: readonly SessionIdentityRecord[];
  nodes?: readonly SessionIdentityRecord[];
  sessionId?: string;
  nodeId?: string;
  fallback: string;
}) {
  return <SessionSource sessions={sessions ?? nodes ?? []} sessionId={sessionId ?? nodeId} fallback={fallback} />;
}
