import { NodeAvatar, NodeSource } from '../../NodeAvatar';
import type { ReviewCase } from '../types';
import './node-identity-case.css';

const nodes = [
  { id: 'node-01', name: '运行协调', role: '规划职责', status: '运行中' },
  { id: 'node-02', name: '运行核对', role: '质量核对', status: '空闲' },
  { id: 'node-03', name: '运行协调（已移除）', role: '原规划职责', status: '已移除', archived: true },
];

function NodeIdentitySample() {
  return <div className="review-node-identities">
    <section aria-label="节点详情头像">
      <h2>节点详情</h2>
      <ul>{nodes.map(node => <li key={node.id}>
        <div className="review-node-identity-avatar">
          <NodeAvatar name={node.name} nodeId={node.id} detail />
          {node.status === '运行中' && <i aria-hidden="true" />}
        </div>
        <div className="review-node-identity-text">
          <strong>{node.name}</strong>
          <span>{node.role} · {node.status}</span>
          <code>{node.id}</code>
        </div>
      </li>)}</ul>
    </section>
    <section aria-label="项目会话历史头像">
      <h2>项目会话历史</h2>
      <ul>{nodes.map(node => <li key={node.id}>
        <NodeSource nodes={nodes} nodeId={node.id} fallback={node.name} />
      </li>)}</ul>
    </section>
  </div>;
}

export const nodeIdentityCase: ReviewCase = {
  entryId: 118, caseId: 'agent-avatar', title: '节点身份图标',
  render: () => <NodeIdentitySample />,
};
