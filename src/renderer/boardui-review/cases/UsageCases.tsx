import { useId, useState } from 'react';
import type { ReviewCase } from '../types';
import './usage-cases.css';

type MeterReading = { label: string; used: number; limit?: number };

const meterReadings: readonly MeterReading[] = [
  { label: '40/100', used: 40, limit: 100 },
  { label: '0/100', used: 0, limit: 100 },
  { label: '未知上限', used: 40 },
  { label: '120/100', used: 120, limit: 100 },
];

function CollectionMeter({ reducedMotion }: { reducedMotion: boolean }) {
  const [reading, setReading] = useState(meterReadings[0]);
  const headingId = useId();
  const labelId = useId();
  const { used, limit } = reading;
  const percentage = limit === undefined ? undefined : used / limit * 100;
  const overLimit = limit !== undefined && used > limit;
  const nearLimit = percentage !== undefined && percentage >= 80;
  const tone = overLimit ? 'danger' : nearLimit ? 'warning' : 'accent';
  const status = limit === undefined ? '上限未提供' : overLimit ? '已超限' : nearLimit ? '接近上限' : '';

  return (
    <div className="boardui-usage" data-reduced-motion={reducedMotion}>
      <section className="boardui-usage__card boardui-usage__card--meter" aria-labelledby={headingId}>
        <h3 id={headingId}>目标与计划</h3>
        <div className="boardui-usage__reading" aria-live="polite" aria-atomic="true">
          <div className="boardui-usage__line">
            <span id={labelId}>采集配额</span>
            <strong className="boardui-usage__number">{limit === undefined ? used : `${used} / ${limit}`} 条</strong>
          </div>
          {status && <p className="boardui-usage__status" data-tone={tone}>{status}</p>}
        </div>
        {limit !== undefined && percentage !== undefined && (
          <>
            <div
              className="boardui-usage__track boardui-usage__track--meter"
              role="meter"
              aria-labelledby={labelId}
              aria-valuemin={0}
              aria-valuemax={limit}
              aria-valuenow={Math.min(used, limit)}
              aria-valuetext={`已采集 ${used} 条，上限 ${limit} 条${status ? `，${status}` : ''}`}
            >
              <span className="boardui-usage__fill" data-tone={tone} style={{ inlineSize: `${Math.min(percentage, 100)}%` }} />
            </div>
            <p className="boardui-usage__meta">
              统计窗口 <time dateTime="2026-12-02T09:00:00+08:00">12 月 2 日 09:00</time>–<time dateTime="2026-12-02T18:00:00+08:00">18:00</time>
            </p>
          </>
        )}
      </section>
      <div className="boardui-usage__choices" role="group" aria-label="采集配额样例">
        {meterReadings.map(option => (
          <button key={option.label} type="button" aria-pressed={option === reading} onClick={() => setReading(option)}>
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

type SampleTime = { dateTime: string; label: string };
type BucketMember = { title: string; tokens: number };
type ContextBucket = {
  kind: 'messages' | 'tools' | 'system' | 'delayed';
  title: string;
  members: readonly BucketMember[];
};
type MeasuredBucket = ContextBucket & { tokens: number };
type ContextSnapshot = {
  used: number;
  source: string;
  recordedAt: SampleTime;
  stale?: boolean;
  capacity?: { total: number; buckets: MeasuredBucket[] };
};

const sharedBuckets: readonly ContextBucket[] = [
  { kind: 'tools', title: '工具', members: [{ title: '工具调用', tokens: 60_000 }, { title: '工具结果', tokens: 120_000 }] },
  { kind: 'system', title: '系统', members: [{ title: '会话指令', tokens: 60_000 }, { title: '工作区说明', tokens: 40_000 }] },
  { kind: 'delayed', title: '延迟计入', members: [{ title: '历史摘要', tokens: 30_000 }] },
];

function nodeASnapshot(latest: boolean): ContextSnapshot {
  const messageBucket: ContextBucket = {
    kind: 'messages',
    title: '消息',
    members: [
      { title: '用户消息', tokens: 210_000 },
      { title: 'Agent 回复', tokens: latest ? 340_000 : 300_000 },
    ],
  };
  const buckets = [messageBucket, ...sharedBuckets].map(bucket => ({
    ...bucket,
    tokens: bucket.members.reduce((total, member) => total + member.tokens, 0),
  }));
  return {
    used: buckets.reduce((total, bucket) => total + bucket.tokens, 0),
    capacity: { total: 1_000_000, buckets },
    source: '节点 A 会话',
    recordedAt: latest
      ? { dateTime: '2026-12-02T10:32:00+08:00', label: '2026-12-02 10:32（UTC+08:00）' }
      : { dateTime: '2026-12-02T10:30:00+08:00', label: '2026-12-02 10:30（UTC+08:00）' },
  };
}

const contextReadings = {
  initial: nodeASnapshot(false),
  latest: nodeASnapshot(true),
  nodeB: {
    used: 22_000,
    source: '节点 B 会话',
    recordedAt: { dateTime: '2026-12-02T09:10:00+08:00', label: '2026-12-02 09:10（UTC+08:00）' },
    stale: true,
  } satisfies ContextSnapshot,
};

const accountLimits: readonly { title: string; used: number; resetAt: SampleTime }[] = [
  { title: '5 小时额度', used: 36, resetAt: { dateTime: '2026-12-02T14:00:00+08:00', label: '2026-12-02 14:00（UTC+08:00）' } },
  { title: '周额度', used: 68, resetAt: { dateTime: '2026-12-07T00:00:00+08:00', label: '2026-12-07 00:00（UTC+08:00）' } },
];

function compactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${tokens / 1_000_000}M`;
  if (tokens >= 1000) return `${tokens / 1000}k`;
  return String(tokens);
}

const exactTokenCount = new Intl.NumberFormat('zh-CN');

function TokenCount({ value, limit }: { value: number; limit?: number }) {
  return (
    <span className="boardui-usage__number">
      <span aria-hidden="true">{compactTokenCount(value)}{limit === undefined ? '' : ` / ${compactTokenCount(limit)}`} token</span>
      <span className="boardui-usage__sr-only">
        {exactTokenCount.format(value)} token{limit === undefined ? '' : `，上限 ${exactTokenCount.format(limit)} token`}
      </span>
    </span>
  );
}

function BucketDetails({ bucket }: { bucket: MeasuredBucket }) {
  const [expanded, setExpanded] = useState(false);
  const membersId = useId();

  return (
    <li>
      <div className="boardui-usage__bucket-row">
        <span className="boardui-usage__swatch" data-bucket={bucket.kind} aria-hidden="true" />
        <span>{bucket.title}</span>
        <TokenCount value={bucket.tokens} />
        <button
          className="boardui-usage__member-toggle"
          type="button"
          aria-label={`${expanded ? '收起' : '展开'}${bucket.title}成员`}
          aria-expanded={expanded}
          aria-controls={membersId}
          onClick={() => setExpanded(!expanded)}
        />
      </div>
      <ul className="boardui-usage__members" id={membersId} hidden={!expanded}>
        {bucket.members.map(member => (
          <li className="boardui-usage__line" key={member.title}>
            <span>{member.title}</span>
            <TokenCount value={member.tokens} />
          </li>
        ))}
      </ul>
    </li>
  );
}

function AccountLimit({ limit, headingId, sourceId }: {
  limit: (typeof accountLimits)[number];
  headingId: string;
  sourceId: string;
}) {
  const titleId = useId();
  const usageId = useId();
  const resetId = useId();

  return (
    <div
      className="boardui-usage__account-limit"
      role="group"
      tabIndex={0}
      aria-labelledby={`${headingId} ${titleId}`}
      aria-describedby={`${usageId} ${sourceId} ${resetId}`}
    >
      <div className="boardui-usage__line">
        <span id={titleId}>{limit.title}</span>
        <span className="boardui-usage__number" id={usageId}>已用 {limit.used}%</span>
      </div>
      <div className="boardui-usage__track boardui-usage__track--account" aria-hidden="true">
        <span className="boardui-usage__fill" data-tone="success" style={{ inlineSize: `${limit.used}%` }} />
      </div>
      <p className="boardui-usage__meta" id={resetId}>重置于 <time dateTime={limit.resetAt.dateTime}>{limit.resetAt.label}</time></p>
    </div>
  );
}

function AccountLimits() {
  const headingId = useId();
  const sourceId = useId();
  return (
    <section className="boardui-usage__account" aria-labelledby={headingId}>
      <h3 id={headingId}>账号额度</h3>
      <p className="boardui-usage__meta" id={sourceId}>来源 样例账号套餐</p>
      {accountLimits.map(limit => <AccountLimit key={limit.title} limit={limit} headingId={headingId} sourceId={sourceId} />)}
    </section>
  );
}

function AgentLimitsCard({ reducedMotion }: { reducedMotion: boolean }) {
  const [node, setNode] = useState<'A' | 'B'>('A');
  const [latest, setLatest] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const headingId = useId();
  const detailsId = useId();
  const sourceId = useId();
  const timeId = useId();
  const snapshot: ContextSnapshot = node === 'A'
    ? latest ? contextReadings.latest : contextReadings.initial
    : contextReadings.nodeB;
  const { used, capacity } = snapshot;
  const percentage = capacity ? Math.round(used / capacity.total * 100) : undefined;

  return (
    <div className="boardui-usage" data-reduced-motion={reducedMotion}>
      <div className="boardui-usage__choices" role="group" aria-label="会话额度样例">
        <button type="button" aria-pressed={node === 'A'} onClick={() => setNode('A')}>节点 A</button>
        <button type="button" aria-pressed={node === 'B'} onClick={() => setNode('B')}>节点 B</button>
        {node === 'A' && (
          <button type="button" onClick={() => setLatest(!latest)}>{latest ? '查看初始快照' : '查看新快照'}</button>
        )}
      </div>
      <div className="boardui-usage__card boardui-usage__card--agent">
        <section className="boardui-usage__context" aria-labelledby={headingId}>
          <div className="boardui-usage__reading" aria-live="polite" aria-atomic="true">
            <div className="boardui-usage__line">
              <h3 id={headingId}>会话上下文</h3>
              <strong><TokenCount value={used} limit={capacity?.total} /></strong>
            </div>
            {!capacity && <p className="boardui-usage__status">上限未提供</p>}
          </div>
          {capacity && (
            <div className="boardui-usage__context-meter">
              <div
                className="boardui-usage__track boardui-usage__track--context"
                role="meter"
                aria-labelledby={headingId}
                aria-valuemin={0}
                aria-valuemax={capacity.total}
                aria-valuenow={used}
                aria-valuetext={`已用 ${exactTokenCount.format(used)} token，上限 ${exactTokenCount.format(capacity.total)} token，使用率 ${percentage}%`}
              >
                {capacity.buckets.map(bucket => (
                  <span
                    key={bucket.kind}
                    className="boardui-usage__fill"
                    data-bucket={bucket.kind}
                    style={{ inlineSize: `${bucket.tokens / capacity.total * 100}%` }}
                  />
                ))}
              </div>
              <span className="boardui-usage__number" aria-hidden="true">{percentage}%</span>
            </div>
          )}
          <div className="boardui-usage__meta" role="group" tabIndex={0} aria-labelledby={sourceId} aria-describedby={timeId}>
            <p id={sourceId}>来源 {snapshot.source}</p>
            <p id={timeId}>
              {snapshot.stale ? '上次更新' : '快照时间'} <time dateTime={snapshot.recordedAt.dateTime}>{snapshot.recordedAt.label}</time>
            </p>
          </div>
          <button
            className="boardui-usage__context-toggle"
            type="button"
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? '收起上下文' : '展开上下文'}
          </button>
          <div className="boardui-usage__context-details" id={detailsId} hidden={!expanded}>
            {capacity ? (
              <ul className="boardui-usage__buckets">
                {capacity.buckets.map(bucket => <BucketDetails key={bucket.kind} bucket={bucket} />)}
                <li className="boardui-usage__bucket-row">
                  <span className="boardui-usage__swatch" aria-hidden="true" />
                  <span>剩余</span>
                  <TokenCount value={capacity.total - used} />
                </li>
              </ul>
            ) : <p className="boardui-usage__meta">分桶明细未提供</p>}
          </div>
        </section>
        <AccountLimits />
      </div>
    </div>
  );
}

export const usageCases: ReviewCase[] = [
  { entryId: 23, caseId: 'meter', title: '用量指示', render: ({ reducedMotion }) => <CollectionMeter reducedMotion={reducedMotion} /> },
  { entryId: 97, caseId: 'agent-limits-card', title: '会话额度', render: ({ reducedMotion }) => <AgentLimitsCard reducedMotion={reducedMotion} /> },
];
