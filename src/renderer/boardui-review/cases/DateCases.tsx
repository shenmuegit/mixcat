import { Fragment, useId, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import { DateCalendar } from './DateCalendar';
import { executionsBetween, isDateKey, localExecutions, monthEnd, monthStart, shiftDay, type LocalExecution } from './review-dates';
import './date-cases.css';

const shanghaiTimeZone = 'Asia/Shanghai';
const shanghaiReviewDate = '2026-12-31';
const retrySampleDate = '2027-01-03';
const shanghaiResults = localExecutions([
  { name: '归档前采集', timestamp: '2026-12-30T15:59:00Z' },
  { name: '零时归档检查', timestamp: '2026-12-30T16:00:00Z' },
  { name: '午夜前采集', timestamp: '2026-12-31T15:59:00Z' },
  { name: '新年零时采集', timestamp: '2026-12-31T16:00:00Z' },
  { name: '重试后补齐的采集', timestamp: '2027-01-03T01:15:00Z' },
], shanghaiTimeZone);

const newYorkTimeZone = 'America/New_York';
const newYorkReviewDate = '2026-03-08';
const newYorkResults = localExecutions([
  { name: '起始日前采集', timestamp: '2026-02-28T04:59:00Z' },
  { name: '月末零时采集', timestamp: '2026-02-28T05:00:00Z' },
  { name: '跳时前采集', timestamp: '2026-03-08T06:59:00Z' },
  { name: '跳时后采集', timestamp: '2026-03-08T07:00:00Z' },
  { name: '区间末日采集', timestamp: '2026-03-09T03:59:00Z' },
  { name: '次日零时采集', timestamp: '2026-03-09T04:00:00Z' },
], newYorkTimeZone);

function ExecutionResults({ results, onRetry }: { results: LocalExecution[]; onRetry?: () => void }) {
  return <section className="review-date-results" aria-label="样例执行结果" aria-live="polite">
    {onRetry ? <div className="review-date-results-message" role="alert">
      <div><Icon name="alert" size={16} /><span>读取执行结果失败</span></div>
      <button type="button" className="review-button" onClick={onRetry}>重试</button>
    </div> : results.length > 0 ? <ul>
      {results.map(row => <li key={row.timestamp}>
        <span>{row.name}</span>
        <time dateTime={row.timestamp}>{row.date} {row.time} <small>{row.offset}</small></time>
      </li>)}
    </ul> : <p className="review-date-results-message" role="status">此日期没有执行结果</p>}
  </section>;
}

function DateCalendarCase() {
  const [selection, setSelection] = useState('');
  const [activeDate, setActiveDate] = useState(shanghaiReviewDate);
  const [retried, setRetried] = useState(false);
  return <section className="review-date-case">
    <h2>执行结果</h2>
    <div className="review-date-inline">
      <DateCalendar today={shanghaiReviewDate} selection={selection} activeDate={activeDate} onActiveDateChange={setActiveDate}
        unavailable={date => date < '2026-12-01' || date > '2027-01-07'} onSelect={setSelection} />
      <div className="review-date-inline-info">
        <span>时区 {shanghaiTimeZone}</span>
        <span>已选 <output aria-label="已选日期">{selection || '全部日期'}</output></span>
      </div>
      <div className="review-date-inline-actions">
        <button type="button" className="review-button" disabled={!selection} onClick={() => setSelection('')}>清除日期</button>
      </div>
    </div>
    <ExecutionResults results={executionsBetween(shanghaiResults, selection)}
      onRetry={selection === retrySampleDate && !retried ? () => setRetried(true) : undefined} />
  </section>;
}

function DatePopover({ label, title, summary, range, children }: {
  label: string;
  title: string;
  summary: string;
  range?: boolean;
  children: (dismiss: () => void) => ReactNode;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [{ open, opening }, setPopover] = useState({ open: false, opening: 0 });

  function dismiss() {
    panel.current?.hidePopover();
    opener.current?.focus({ preventScroll: true });
  }

  return <>
    <button type="button" className="review-button review-date-trigger" ref={opener} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id}>
      <span>{label}</span>
      <span className="review-date-trigger-summary">{summary}</span>
      <Icon name="chevronDown" size={14} />
    </button>
    <div id={id} ref={panel} popover="auto" role="dialog" aria-label={title} className="review-date-popover" data-range={range}
      onBeforeToggle={event => {
        const nextOpen = event.newState === 'open';
        setPopover(current => ({ open: nextOpen, opening: current.opening + (nextOpen ? 1 : 0) }));
      }}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dismiss();
      }}>
      {open && <Fragment key={opening}>{children(dismiss)}</Fragment>}
    </div>
  </>;
}

function DateInput({ label, name, value, error, onChange }: {
  label: string;
  name?: string;
  value: string;
  error: string;
  onChange: (date: string) => void;
}) {
  const errorId = useId();
  return <div className="review-date-field">
    <label>
      {label}
      <input type="text" aria-label={name ?? label} value={value} placeholder="YYYY-MM-DD" autoComplete="off" spellCheck={false}
        aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
        onChange={event => onChange(event.currentTarget.value)} />
    </label>
    {error && <p id={errorId} className="review-date-field-error" role="status">{error}</p>}
  </div>;
}

function DatePickerActions({ disabled, onClear, onCancel }: {
  disabled: boolean;
  onClear: () => void;
  onCancel: () => void;
}) {
  return <div className="review-date-picker-actions">
    <button type="button" className="review-button" onClick={onClear}>清除</button>
    <button type="button" className="review-button" onClick={onCancel}>取消</button>
    <button type="submit" className="review-button review-date-apply" disabled={disabled}>应用</button>
  </div>;
}

const dateInputError = '请输入有效日期（YYYY-MM-DD）。';

function SingleDateEditor({ value, onApply, onCancel }: {
  value: string;
  onApply: (date: string) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState(value);
  const [activeDate, setActiveDate] = useState(value || shanghaiReviewDate);
  const valid = isDateKey(input);
  const error = input && !valid ? dateInputError : '';
  function update(next: string) {
    setInput(next);
    if (isDateKey(next)) setActiveDate(next);
  }

  return <form onSubmit={event => {
    event.preventDefault();
    if (!error) onApply(input);
  }}>
    <DateCalendar today={shanghaiReviewDate} selection={valid ? input : ''} activeDate={activeDate}
      onActiveDateChange={setActiveDate} focusOnMount onSelect={update} />
    <footer className="review-date-footer">
      <div className="review-date-fields">
        <DateInput label="日期" name="单日日期" value={input} error={error} onChange={update} />
      </div>
      <p className="review-date-timezone">时区 {shanghaiTimeZone}</p>
      <DatePickerActions disabled={Boolean(error)} onCancel={onCancel} onClear={() => update('')} />
    </footer>
  </form>;
}

function DatePickerCase() {
  const [selection, setSelection] = useState('');
  return <section className="review-date-case">
    <h2>执行结果</h2>
    <DatePopover label="日期" title="单日筛选" summary={selection || '全部日期'}>
      {dismiss => <SingleDateEditor value={selection} onCancel={dismiss} onApply={date => {
        setSelection(date);
        dismiss();
      }} />}
    </DatePopover>
    <ExecutionResults results={executionsBetween(shanghaiResults, selection)} />
  </section>;
}

type DateRange = { start: string; end: string };
const emptyRange: DateRange = { start: '', end: '' };

function DateRangeEditor({ value, onApply, onCancel }: {
  value: DateRange;
  onApply: (range: DateRange) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState(value);
  const [activeDate, setActiveDate] = useState(value.start || newYorkReviewDate);
  const validStart = isDateKey(input.start);
  const validEnd = isDateKey(input.end);
  const reversed = validStart && validEnd && input.start > input.end;
  const startError = input.start && !validStart ? dateInputError : '';
  const endError = input.end && !validEnd ? dateInputError : reversed ? '结束日期不得早于开始日期。' : '';
  const canApply = (!input.start && !input.end) || (validStart && validEnd && !reversed);

  function setBoundary(boundary: keyof DateRange, date: string) {
    setInput(current => ({ ...current, [boundary]: date }));
    if (isDateKey(date)) setActiveDate(date);
  }

  function selectDate(date: string) {
    if (!validStart || input.end) setInput({ start: date, end: '' });
    else if (date < input.start) setInput({ start: date, end: input.start });
    else setInput({ start: input.start, end: date });
  }

  function setPreset(start: string, end: string) {
    setInput({ start, end });
    setActiveDate(start);
  }

  return <form onSubmit={event => {
    event.preventDefault();
    if (canApply) onApply(input);
  }}>
    <div className="review-date-presets">
      <button type="button" className="review-button" onClick={() => setPreset(shiftDay(newYorkReviewDate, -6), newYorkReviewDate)}>
        过去 7 天
      </button>
      <button type="button" className="review-button" onClick={() => setPreset(monthStart(newYorkReviewDate), monthEnd(newYorkReviewDate))}>
        本月
      </button>
    </div>
    <DateCalendar today={newYorkReviewDate} selection={validStart ? input.start : ''}
      selectionEnd={validEnd && !reversed ? input.end : ''} activeDate={activeDate}
      onActiveDateChange={setActiveDate} focusOnMount onSelect={selectDate} />
    <footer className="review-date-footer">
      <div className="review-date-fields">
        <DateInput label="开始日期" value={input.start} error={startError} onChange={date => setBoundary('start', date)} />
        <DateInput label="结束日期" value={input.end} error={endError} onChange={date => setBoundary('end', date)} />
      </div>
      <p className="review-date-timezone"><span>时区 {newYorkTimeZone}</span><span>样例日期 {newYorkReviewDate}</span></p>
      <DatePickerActions disabled={!canApply} onCancel={onCancel} onClear={() => setInput(emptyRange)} />
    </footer>
  </form>;
}

function DateRangePickerCase() {
  const [selection, setSelection] = useState(emptyRange);
  return <section className="review-date-case">
    <h2>执行结果</h2>
    <DatePopover label="日期区间" title="日期区间" range
      summary={selection.start ? `${selection.start} 至 ${selection.end}` : '全部日期'}>
      {dismiss => <DateRangeEditor value={selection} onCancel={dismiss} onApply={range => {
        setSelection(range);
        dismiss();
      }} />}
    </DatePopover>
    <ExecutionResults results={executionsBetween(newYorkResults, selection.start, selection.end)} />
  </section>;
}

export const dateCases: ReviewCase[] = [
  { entryId: 32, caseId: 'date-calendar', title: '内联月历', render: () => <DateCalendarCase /> },
  { entryId: 71, caseId: 'date-picker', title: '单日筛选', render: () => <DatePickerCase /> },
  { entryId: 72, caseId: 'date-range-picker', title: '日期区间', render: () => <DateRangePickerCase /> },
];
