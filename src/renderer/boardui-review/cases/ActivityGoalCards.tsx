import { useState, type CSSProperties } from 'react';
import { MatrixDetail, MetricRunList, matrixNumber, type MetricSelection } from './MetricMatrixParts';
import {
  activityByDate, activityDateLabel, activityGoals, activityTimeZone, checkBreakdown, goalSampleDates,
  linkedActivitySelection, scoreChecks,
} from './activity-metric-data';

type CheckScore = ReturnType<typeof checkBreakdown>[number];
type GoalReading = ReturnType<typeof activityGoals>[number];

function CheckFormula({ check }: { check: CheckScore }) {
  if (!check.records || check.passed === null || check.points === null) {
    return <p>缺少这一分项的原始记录。权重 {check.weight} 分。</p>;
  }
  return <p><strong>{check.passed} / {check.records.length} 项</strong>通过，{check.passed} ÷ {check.records.length} × {check.weight} = <strong>{matrixNumber.format(check.points)} 分</strong>。</p>;
}

export function FixedRuleScoreCase() {
  const [missing, setMissing] = useState('');
  const [detail, setDetail] = useState<MetricSelection<CheckScore | 'rules'> | null>(null);
  const checks = checkBreakdown(missing);
  const total = checks.every(check => check.points !== null)
    ? checks.reduce((sum, check) => sum + (check.points ?? 0), 0)
    : null;
  return <div className="review-activity">
    <label className="review-activity-controls">检查样例
      <select className="review-button" value={missing} onChange={event => setMissing(event.currentTarget.value)}>
        <option value="">分项齐全</option>
        {scoreChecks.map(check => <option value={check.id} key={check.id}>缺少{check.label}</option>)}
      </select>
    </label>
    <article className="review-activity-card review-activity-score" aria-label="检查得分">
      <header className="review-activity-heading"><h2>检查得分</h2><span>规则 v1 · 100 分制</span></header>
      <div className="review-activity-score-dial">
        {checks.map(check => {
          const style = {
            '--arc-from': `${check.start * 1.8 + 2}deg`,
            '--arc-through': `${check.start * 1.8 + 2 + (check.points ?? 0) / check.weight * (check.weight * 1.8 - 4)}deg`,
            '--arc-to': `${(check.start + check.weight) * 1.8 - 2}deg`,
          } as CSSProperties;
          return <span key={check.id} className="review-activity-score-arc review-activity-shape"
            data-metric={check.id} data-missing={check.points === null || undefined} style={style} aria-hidden="true" />;
        })}
        <output className="review-activity-score-value" aria-label="检查总分">
          {total === null ? <span>数据不足</span> : <><strong>{matrixNumber.format(total)}</strong><span> 分</span></>}
        </output>
      </div>
      <div className="review-activity-score-rows" role="group" aria-label="检查分项">
        {checks.map(check => <button key={check.id} type="button" className="review-activity-reading review-activity-check"
          data-metric={check.id} aria-haspopup="dialog" onClick={event => setDetail({ item: check, trigger: event.currentTarget })}>
          <span className="review-activity-check-name"><i className="review-activity-marker" aria-hidden="true" />{check.label}</span>
          <span className="review-activity-check-count">{check.records ? `${check.passed} / ${check.records.length} 项` : '无原始记录'}</span>
          <strong>{check.points === null ? '缺项' : `${matrixNumber.format(check.points)} 分`}</strong>
        </button>)}
      </div>
      <button type="button" className="review-button review-activity-rules" aria-haspopup="dialog"
        onClick={event => setDetail({ item: 'rules', trigger: event.currentTarget })}>查看计算规则</button>
      {detail && <MatrixDetail title={detail.item === 'rules' ? '查看计算规则' : `${detail.item.label}明细`}
        trigger={detail.trigger} onClose={() => setDetail(null)}>
        <div className="review-activity-detail" data-enter="">
          {detail.item === 'rules' ? <>
            <p>规则 v1。交付文件 50 分、格式校验 30 分、复核清单 20 分。</p>
            <p>分项得分 = 通过项 ÷ 检查项 × 权重。三项齐全时相加，缺项时只显示已有分项。</p>
            <dl className="review-activity-rule-summary">
              {checks.map(check => <div key={check.id}><dt>{check.label}</dt><dd><CheckFormula check={check} /></dd></div>)}
            </dl>
            <p><strong>{total === null ? '数据不足' : `总分 ${matrixNumber.format(total)} / 100`}</strong></p>
          </> : <>
            <CheckFormula check={detail.item} />
            {detail.item.records && <ul className="review-activity-records">
              {detail.item.records.map(record => <li key={record.id}>
                <span>{record.label}<code>{record.id}</code></span><strong>{record.passed ? '通过' : '未通过'}</strong>
              </li>)}
            </ul>}
          </>}
        </div>
      </MatrixDetail>}
    </article>
  </div>;
}

function goalAmount(metric: GoalReading) {
  const count = metric.observation.count;
  if (count === null) return '记录缺失';
  return `${metric.target ? `${count} / ${metric.target.count}` : count} ${metric.unit}`;
}

function goalResult(metric: GoalReading) {
  if (!metric.target) return '未设置目标';
  if (metric.percentage === null) return `目标 ${metric.target.count} ${metric.unit}`;
  return `${matrixNumber.format(metric.percentage)}%${metric.percentage > 100 ? ' · 超目标' : ''}`;
}

export function ActivityTargetCase() {
  const linkedDate = linkedActivitySelection.targetDate;
  const [date, setDate] = useState(linkedDate);
  const [changed, setChanged] = useState(false);
  const [detail, setDetail] = useState<MetricSelection<GoalReading> | null>(null);
  const day = activityByDate.get(date)!;
  const targets = activityGoals(day);
  const dates = goalSampleDates.includes(linkedDate) ? goalSampleDates : [...goalSampleDates, linkedDate].sort();
  return <div className="review-activity">
    <label className="review-activity-controls">样例日期
      <select className="review-button" value={date} onChange={event => {
        setDate(event.currentTarget.value);
        setChanged(true);
      }}>
        {dates.map(day => <option value={day} key={day}>{activityDateLabel(day, true)}</option>)}
      </select>
    </label>
    <article className="review-activity-card review-activity-targets" aria-label="目标完成情况">
      <header className="review-activity-heading" key={date} data-date-change={changed || undefined}>
        <h2><time dateTime={date}>{activityDateLabel(date, true)}</time></h2><span>示例项目 · 日目标</span>
      </header>
      <div className="review-activity-rings" key={`rings-${date}`} data-date-change={changed || undefined} aria-hidden="true">
        {targets.map(metric => metric.percentage !== null && <i key={metric.id}
          className="review-activity-progress review-activity-goal-arc review-activity-shape"
          data-metric={metric.id} style={{ '--activity-progress': `${Math.min(metric.percentage, 100)}%` } as CSSProperties} />)}
      </div>
      <div className="review-activity-goal-list" role="group" aria-label="项目目标">
        {targets.map(metric => <button type="button" className="review-activity-reading review-activity-goal"
          key={metric.id} data-metric={metric.id} data-has-ring={metric.percentage !== null || undefined} aria-haspopup="dialog"
          onClick={event => setDetail({ item: metric, trigger: event.currentTarget })}>
          <span className="review-activity-goal-name"><i className="review-activity-marker" aria-hidden="true" />{metric.label}</span>
          <strong>{goalAmount(metric)}</strong>
          <span className="review-activity-goal-result" data-over={metric.percentage !== null && metric.percentage > 100 || undefined}>
            {goalResult(metric)}
          </span>
        </button>)}
      </div>
      {detail && <MatrixDetail title={`${detail.item.label} · 目标来源`} trigger={detail.trigger} onClose={() => setDetail(null)}>
        <div className="review-activity-detail">
          <p><time dateTime={date}>{activityDateLabel(date, true)}</time> · {activityTimeZone}</p>
          <p><strong>{goalAmount(detail.item)}</strong> · {goalResult(detail.item)}</p>
          <dl className="review-activity-source-records">
            <div><dt>{detail.item.observation.label}</dt>
              <dd><code>{detail.item.observation.id}</code><strong>{detail.item.observation.count === null
                ? '记录缺失' : `${detail.item.observation.count} ${detail.item.unit}`}</strong></dd></div>
            {detail.item.target && <div><dt>单日目标记录</dt>
              <dd><code>{detail.item.target.id}</code><strong>{detail.item.target.count} {detail.item.unit}</strong></dd></div>}
          </dl>
          {detail.item.percentage !== null && <p>{detail.item.observation.count} ÷ {detail.item.target?.count} × 100% = {matrixNumber.format(detail.item.percentage)}%。</p>}
          {detail.item.id === 'runs' && day.records && <MetricRunList runs={day.records} />}
        </div>
      </MatrixDetail>}
    </article>
  </div>;
}
