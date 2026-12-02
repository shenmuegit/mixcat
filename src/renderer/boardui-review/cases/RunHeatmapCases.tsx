import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  annualRunWeeks, annualTriggers, hourlyDates, hourlyIntervals, hourlyRunMatrix, matrixTimeZone, repeatedHourSegments,
  type AnnualDay, type AnnualTrigger, type HourlyCell,
} from './metric-matrix-data';
import {
  HeatLegend, MatrixDetail, MetricPlotChange, MetricRunList, heatLevel, matrixNumber, navigatePlot, runCount,
  type MetricSelection,
} from './MetricMatrixParts';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function AnnualGrid({ weeks, active, onFocus, onOpen }: {
  weeks: ReturnType<typeof annualRunWeeks>; active: string; onFocus: (date: string) => void;
  onOpen: (item: AnnualDay, trigger: HTMLButtonElement) => void;
}) {
  const monthStarts = weeks.flatMap((week, column) => week.flatMap(day => {
    if (!day?.date.endsWith('-01')) return [];
    return [{ month: Number(day.date.slice(5, 7)), column }];
  }));
  return <div className="review-matrix-annual-plot">
    <div className="review-matrix-months" aria-hidden="true">
      {monthStarts.map(({ month, column }) => <span key={month} style={{ gridColumnStart: column + 2 }}>{month} 月</span>)}
    </div>
    <div role="grid" aria-label="年度运行日历" aria-rowcount={7} aria-colcount={53} data-matrix-navigation="">
      {weekdays.map((weekday, row) => <div role="row" className="review-matrix-annual-row" key={weekday}>
        <span className="review-matrix-weekday" aria-hidden="true">{weekday}</span>
        {weeks.map((week, column) => {
          const day = week[row];
          if (!day) return <span role="gridcell" aria-disabled="true" aria-colindex={column + 1} key={column} />;
          return <span role="gridcell" aria-colindex={column + 1} key={column} aria-selected={day.date === active}>
            <button type="button" className="review-matrix-day" data-heat-level={heatLevel(day.count)}
              data-matrix-index={column * 7 + row} tabIndex={day.date === active ? 0 : -1}
              title={`${day.date} · ${runCount(day.count)}`} aria-label={`${day.date}，${runCount(day.count)}`}
              aria-haspopup="dialog" onFocus={() => onFocus(day.date)}
              onKeyDown={event => {
                const offsets: Record<string, number> = {
                  ArrowLeft: -7, ArrowRight: 7,
                  ArrowUp: row === 0 ? 0 : -1,
                  ArrowDown: row === weekdays.length - 1 ? 0 : 1,
                };
                const offset = offsets[event.key];
                navigatePlot(event, offset === undefined ? undefined : column * 7 + row + offset);
              }}
              onClick={event => onOpen(day, event.currentTarget)} />
          </span>;
        })}
      </div>)}
    </div>
  </div>;
}

export function AnnualRunCalendar({ reducedMotion }: { reducedMotion: boolean }) {
  const [year, setYear] = useState('2026');
  const [trigger, setTrigger] = useState<AnnualTrigger | '全部'>('全部');
  const [activeDate, setActiveDate] = useState('2026-03-07');
  const [tableOpen, setTableOpen] = useState(false);
  const [detail, setDetail] = useState<MetricSelection<AnnualDay> | null>(null);
  const weeks = useMemo(() => annualRunWeeks(year, trigger), [year, trigger]);
  const dates = weeks.flat().filter(day => day !== null);
  const active = dates.find(day => day.date === activeDate) ?? dates[0];
  const knownCount = dates.reduce((total, day) => total + (day.count ?? 0), 0);
  function openDay(item: AnnualDay, trigger: HTMLButtonElement) {
    setActiveDate(item.date);
    setDetail({ item, trigger });
  }
  return <section className="review-matrix-case review-matrix-annual">
    <div className="review-matrix-card">
      <header className="review-matrix-card-header">
        <div>
          <h2>本年运行</h2>
          <p className="review-matrix-annual-total"><strong>{matrixNumber.format(knownCount)}</strong> 次已知运行</p>
        </div>
        <div className="review-matrix-controls">
          <label>年份<select className="review-button" aria-label="年份" value={year} onChange={event => setYear(event.currentTarget.value)}>
            <option value="2025">2025 年</option><option value="2026">2026 年</option>
          </select></label>
          <label>运行类型<select className="review-button" aria-label="运行类型" value={trigger}
            onChange={event => setTrigger(event.currentTarget.value as AnnualTrigger | '全部')}>
            {['全部', ...annualTriggers].map(type => <option key={type}>{type}</option>)}
          </select></label>
        </div>
      </header>
      <p className="review-matrix-scope">{matrixTimeZone} · {trigger === '全部' ? '定时／手动／补跑' : trigger}</p>
      <div className="review-matrix-scroll review-matrix-annual-scroll" role="region" aria-label="按周查阅运行日历">
        <MetricPlotChange revision={`${year}/${trigger}`} duration={160} reducedMotion={reducedMotion}>
          <AnnualGrid weeks={weeks} active={active.date} onFocus={setActiveDate} onOpen={openDay} />
        </MetricPlotChange>
      </div>
      <div className="review-matrix-card-foot">
        <HeatLegend missing="记录缺失" />
        <button type="button" className="review-button" aria-expanded={tableOpen} aria-controls="annual-run-values"
          onClick={() => setTableOpen(!tableOpen)}>{tableOpen ? '隐藏数值表' : '数值表'}</button>
      </div>
      <p className="review-matrix-readout">{active.date} <strong>{runCount(active.count)}</strong></p>
    </div>
    {tableOpen && <div id="annual-run-values" className="review-matrix-scroll review-matrix-value-table" tabIndex={0}
      role="region" aria-label="按日期查阅年度运行记录">
      <table aria-label="年度运行数值表">
        <thead><tr><th scope="col">启动日期</th><th scope="col">运行次数</th></tr></thead>
        <tbody>{dates.map(day => <tr key={day.date}>
          <th scope="row"><button type="button" aria-label={day.date} aria-haspopup="dialog"
            onClick={event => openDay(day, event.currentTarget)}>{day.date}</button></th>
          <td>{runCount(day.count)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {detail && <MatrixDetail title={`${detail.item.date} · 采集运行`} trigger={detail.trigger} onClose={() => setDetail(null)}>
      <p className="review-matrix-scope">{matrixTimeZone} · {trigger === '全部' ? '定时／手动／补跑' : trigger}</p>
      <p className="review-matrix-detail-value">{runCount(detail.item.count)}</p>
      <MetricRunList runs={detail.item.runs} describe={run => `${run.name} · ${run.trigger}`} />
    </MatrixDetail>}
  </section>;
}

function hourlyLabel(cell: HourlyCell) {
  return `${cell.node.name} ${cell.node.id}，${cell.interval.start}–${cell.interval.end}`;
}

function hourlyCount(count: number | null) {
  return count === null ? '未知' : runCount(count);
}

function HourlyGrid({ matrix, active, onFocus, onOpen }: {
  matrix: ReturnType<typeof hourlyRunMatrix>; active: number; onFocus: (index: number) => void;
  onOpen: (item: HourlyCell, trigger: HTMLButtonElement) => void;
}) {
  const columns = hourlyIntervals.length;
  const activeColumn = active % columns;
  const activeRow = Math.floor(active / columns);
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, row: number, column: number) {
    const index = row * columns + column;
    const targets: Record<string, number> = {
      ArrowUp: row > 0 ? index - columns : index,
      ArrowDown: row < matrix.length - 1 ? index + columns : index,
      ArrowLeft: column > 0 ? index - 1 : index,
      ArrowRight: column < columns - 1 ? index + 1 : index,
      Home: row * columns, End: (row + 1) * columns - 1,
    };
    navigatePlot(event, targets[event.key]);
  }

  return <table role="grid" aria-label="节点运行时段" className="review-matrix-hourly-grid" data-matrix-navigation="">
    <colgroup><col className="review-matrix-hourly-node-column" />{hourlyIntervals.map(interval => <col key={interval.start} />)}</colgroup>
    <thead><tr><th scope="col">节点 <small>每列 2 小时</small></th>
      {hourlyIntervals.map((interval, column) => <th key={interval.start} scope="col" data-active={column === activeColumn}
        aria-label={`${interval.start}–${interval.end}`} title={`${interval.start}–${interval.end}`}>{interval.start}</th>)}
    </tr></thead>
    <tbody>{matrix.map((row, rowIndex) => <tr key={row[0].node.id}>
      <th scope="row" data-active={rowIndex === activeRow}>{row[0].node.name}<code>{row[0].node.id}</code></th>
      {row.map((cell, column) => {
        const index = rowIndex * columns + column;
        return <td role="gridcell" key={cell.interval.start} aria-selected={index === active}>
          <button type="button" data-heat-level={heatLevel(cell.count)} aria-haspopup="dialog"
            aria-label={`${hourlyLabel(cell)}，${hourlyCount(cell.count)}`} tabIndex={index === active ? 0 : -1}
            title={`${hourlyLabel(cell)} · ${hourlyCount(cell.count)}`}
            data-matrix-index={index} onFocus={() => onFocus(index)}
            onKeyDown={event => onKeyDown(event, rowIndex, column)} onClick={event => onOpen(cell, event.currentTarget)}>
            {cell.count ?? '未知'}
          </button>
        </td>;
      })}
    </tr>)}</tbody>
  </table>;
}

export function HourlyRunHeatmap({ reducedMotion }: { reducedMotion: boolean }) {
  const [date, setDate] = useState<string>(hourlyDates[0]);
  const [tableOpen, setTableOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [detail, setDetail] = useState<MetricSelection<HourlyCell> | null>(null);
  const matrix = useMemo(() => hourlyRunMatrix(date), [date]);
  const cells = matrix.flat();
  const activeCell = cells[active];

  function openSlot(item: HourlyCell, trigger: HTMLButtonElement) {
    setActive(cells.indexOf(item));
    setDetail({ item, trigger });
  }

  return <section className="review-matrix-case review-matrix-hourly">
    <div className="review-matrix-card">
      <header className="review-matrix-card-header">
        <div><h2>节点运行次数</h2><p className="review-matrix-scope">{matrixTimeZone}</p></div>
        <div className="review-matrix-controls">
          <label>日期<select className="review-button" aria-label="切换日期" value={date}
            onChange={event => setDate(event.currentTarget.value)}>
            {hourlyDates.map(day => <option key={day}>{day}</option>)}
          </select></label>
        </div>
      </header>
      <div className="review-matrix-scroll review-matrix-hourly-scroll" role="region" aria-label="按时段查阅节点运行">
        <MetricPlotChange revision={date} duration={150} reducedMotion={reducedMotion} crossfade={false}>
          <HourlyGrid matrix={matrix} active={active} onFocus={setActive} onOpen={openSlot} />
        </MetricPlotChange>
      </div>
      <p className="review-matrix-readout">{hourlyLabel(activeCell)} <strong>{hourlyCount(activeCell.count)}</strong></p>
      {date === hourlyDates[0] && <p className="review-matrix-scope">首列含 {repeatedHourSegments[0].label} 与 {repeatedHourSegments[1].label} 两段。</p>}
      <div className="review-matrix-card-foot">
        <HeatLegend missing="未知" />
        <button type="button" className="review-button" aria-expanded={tableOpen} aria-controls="hourly-run-values"
          onClick={() => setTableOpen(!tableOpen)}>{tableOpen ? '隐藏数值表' : '查看数值表'}</button>
      </div>
    </div>
    {tableOpen && <div id="hourly-run-values" className="review-matrix-scroll review-matrix-value-table" tabIndex={0}
      role="region" aria-label="按节点查阅运行记录">
      <table aria-label="节点运行时段数值表">
        <thead><tr><th scope="col">节点</th><th scope="col">本地时段</th><th scope="col">运行次数</th></tr></thead>
        <tbody>{cells.map(cell => <tr key={`${cell.node.id}/${cell.interval.start}`}>
          <th scope="row"><button type="button" aria-label={hourlyLabel(cell)} aria-haspopup="dialog"
            onClick={event => openSlot(cell, event.currentTarget)}>{cell.node.name} <code>{cell.node.id}</code></button></th>
          <td>{cell.interval.start}–{cell.interval.end}{cell.segments.map(segment => <small key={segment.label}>{segment.label} · {runCount(segment.records.length)}</small>)}</td>
          <td>{hourlyCount(cell.count)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {detail && <MatrixDetail title={hourlyLabel(detail.item)} trigger={detail.trigger} onClose={() => setDetail(null)}>
      <p className="review-matrix-scope">{date} · {matrixTimeZone}</p>
      <p className="review-matrix-detail-value">{hourlyCount(detail.item.count)}</p>
      {detail.item.segments.length ? detail.item.segments.map(segment => <section className="review-matrix-hour-segment" key={segment.label}>
        <h3>{segment.label} <span>{runCount(segment.records.length)}</span></h3>
        <MetricRunList runs={segment.records} />
      </section>) : <MetricRunList runs={detail.item.runs} />}
    </MatrixDetail>}
  </section>;
}
