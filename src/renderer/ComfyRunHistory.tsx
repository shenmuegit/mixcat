import type { ArtifactRef, RunView } from '../shared/comfy';
import type { ComfyRunPage } from '../shared/comfy-workspace';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

const statusNames: Record<RunView['status'], string> = {
  prepared: '已准备', submitting: '提交中', submission_unknown: '提交结果待核对',
  queued: '原生队列中', running: '运行中', downloading: '下载中', succeeded: '原生工作流完成',
  failed: '失败', cancel_requested: '已请求取消', cancelled: '已确认取消', needs_reconciliation: '状态待核对',
};
const statusTones: Partial<Record<RunView['status'], string>> = {
  succeeded: 'success', failed: 'danger', submission_unknown: 'warning', needs_reconciliation: 'warning',
  cancel_requested: 'warning', queued: 'accent', running: 'accent', downloading: 'accent',
};
const bytes = new Intl.NumberFormat('zh-CN');

function RunStatus({ status }: { status: RunView['status'] }) {
  const tone = statusTones[status];
  return <span className="comfy-run-status" data-tone={tone}>
    {tone === 'success' ? <Icon name="check" size={14} /> :
      tone === 'danger' || tone === 'warning' ? <Icon name="alert" size={14} /> : <span aria-hidden="true" />}
    {statusNames[status] ?? status}
  </span>;
}

function RunAssets({ title, assets, recovered, busy, onAsset }: {
  title: string; assets: ArtifactRef[]; recovered?: boolean; busy: boolean;
  onAsset(assetId: string, open: boolean): void;
}) {
  return <section className="comfy-output-group">
    <h4>{title}</h4>
    {recovered && <p>原生后处理未完成。</p>}
    {assets.length ? <div className="comfy-output-grid">{assets.map(asset =>
      <article className="comfy-output" key={asset.id}>
        <div className="comfy-output-file">
          <Icon name={asset.mime?.startsWith('image/') ? 'canvas' : 'note'} size={18} />
          <div><strong>{asset.relativePath.split(/[/\\]/).filter(Boolean).at(-1) || asset.relativePath}</strong>
            <span>{asset.relativePath} · {bytes.format(asset.bytes)} B</span></div>
        </div>
        <div className="comfy-output-actions">
          <button type="button" className="button secondary compact" disabled={busy}
            aria-label={`打开成果 ${asset.relativePath}`} onClick={() => onAsset(asset.id, true)}>打开成果</button>
          <button type="button" className="text-button" disabled={busy}
            aria-label={`引用到助手并反馈 ${asset.relativePath}`} onClick={() => onAsset(asset.id, false)}>引用到助手并反馈</button>
        </div>
      </article>,
    )}</div> : <p>此运行暂无可打开的原生成果。</p>}
  </section>;
}

export function ComfyRunHistory({
  page, selected, error, loading, busy, onSelect, onClose, onMore, onStop, onAsset,
}: {
  page: ComfyRunPage;
  selected: RunView | null;
  error: string;
  loading: boolean;
  busy: boolean;
  onSelect(runId: string): void;
  onClose(): void;
  onMore(cursor: string): void;
  onStop(runId: string, action: 'stop_waiting' | 'cancel_remote'): void;
  onAsset(run: RunView, assetId: string, open: boolean): void;
}) {
  const cursor = page.nextCursor;
  const recovered = selected?.recoveredAssets;
  return <Dialog title="ComfyUI 运行记录" className="comfy-run-history" wide onClose={onClose}>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="comfy-run-history-body">
      <div className="comfy-run-library">
        {page.runs.length > 0 ? <ul className="comfy-run-list" aria-label="运行列表">
          {page.runs.map(run => <li key={run.id} className="comfy-run-row">
            <button className="comfy-run-choice" type="button" aria-pressed={selected?.id === run.id} title={run.id}
              onClick={() => onSelect(run.id)}>
              <RunStatus status={run.status} />
              <code>{run.id.slice(0, 12)}</code>
            </button>
          </li>)}
        </ul> : <p className="comfy-run-empty" role="status">{loading ? '正在读取运行记录…' : '暂无运行记录。'}</p>}
        {cursor && <button type="button" className="button secondary compact" disabled={busy} onClick={() => onMore(cursor)}>加载更早记录</button>}
      </div>
      {selected ? <section className="comfy-run-detail" key={selected.id} aria-label="运行详情" tabIndex={0}>
        <header className="comfy-run-detail-header">
          <h3><RunStatus status={selected.status} /></h3>
          <div className="comfy-run-detail-actions">
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => onStop(selected.id, 'stop_waiting')}>停止等待</button>
            <button type="button" className="button secondary compact" disabled={busy}
              onClick={() => onStop(selected.id, 'cancel_remote')}>请求远端取消</button>
          </div>
        </header>
        <dl className="comfy-run-identifiers">
          <div><dt>运行 ID</dt><dd><code>{selected.id}</code></dd></div>
          <div><dt>原生运行 ID</dt><dd>{selected.promptId ? <code>{selected.promptId}</code> : '未返回'}</dd></div>
        </dl>
        <p className="comfy-run-note">停止等待会保留远端任务身份，重开时核对原任务。</p>
        {selected.waiting === false && <p className="comfy-run-note">已停止本地等待。</p>}
        {selected.nativeStop === 'removed' && <p className="comfy-run-note">已从本地原生队列移除。远端任务状态另列。</p>}
        {selected.validationWarning && <p className="inline-warning" role="status">部分输出分支未通过校验：{selected.validationWarning.message}</p>}
        {selected.error && <p className="inline-error" role="alert">{selected.error.message}</p>}
        {!!selected.providerJobs?.length && <section className="comfy-run-providers">
          <h4>供应商任务</h4>
          <ul>{selected.providerJobs.map(job => <li key={job.jobId}>
            <span>节点 {job.nodeId} · {job.status}{job.rawStatus ? `（${job.rawStatus}）` : ''}</span>
            <code>{job.jobId}</code>
            {job.cancelOutcome && <span>取消结果　{job.cancelOutcome}</span>}
            {!job.waiting && <span>已停止本地等待</span>}
            {job.failure && <span>{job.failure.message}</span>}
          </li>)}</ul>
        </section>}
        <RunAssets title="原生工作流成果" assets={selected.assets} busy={busy}
          onAsset={(assetId, open) => onAsset(selected, assetId, open)} />
        {!!recovered?.length && <RunAssets title="恢复的供应商中间产物" assets={recovered} busy={busy} recovered
          onAsset={(assetId, open) => onAsset(selected, assetId, open)} />}
      </section> : <p className="comfy-run-empty">{page.runs.length > 0 ? '选择一条运行查看详情。' : ''}</p>}
    </div>
  </Dialog>;
}
