import { Fragment, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../../Icon';
import type { ReviewCase } from '../types';
import './number-time-cases.css';

const minQuantity = 1;
const maxQuantity = 10;
const initialQuantity = 5;

function wholeNumber(input: string) {
  const value = input.trim();
  return /^-?\d+$/.test(value) ? Number(value) : undefined;
}

function NumberFieldCase() {
  const inputId = useId();
  const hintId = useId();
  const errorId = useId();
  const field = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState(String(initialQuantity));
  const [applied, setApplied] = useState(initialQuantity);
  const [error, setError] = useState('');
  const quantity = wholeNumber(input);
  const atMinimum = quantity !== undefined && quantity <= minQuantity;
  const atMaximum = quantity !== undefined && quantity >= maxQuantity;
  const withinBounds = quantity !== undefined && quantity >= minQuantity && quantity <= maxQuantity;

  function update(next: string) {
    setInput(next);
    setError('');
  }

  function step(delta: -1 | 1) {
    if (delta < 0 ? atMinimum : atMaximum) return;
    update(String(Math.max(minQuantity, Math.min(maxQuantity, (quantity ?? applied) + delta))));
  }

  function apply() {
    if (quantity !== undefined && withinBounds) {
      update(String(quantity));
      setApplied(quantity);
      return;
    }

    if (!input.trim()) setError('请输入采集条数。');
    else if (quantity === undefined) setError('请输入整数。');
    else if (atMinimum) setError(`采集条数不能少于 ${minQuantity} 条。`);
    else setError(`采集条数不能超过 ${maxQuantity} 条。`);
    field.current?.focus();
  }

  return <form className="review-fields-panel review-fields-number-form" onSubmit={event => {
    event.preventDefault();
    apply();
  }}>
    <label className="review-fields-number-label" htmlFor={inputId}>每次采集条数上限</label>
    <div className="review-fields-number" data-invalid={Boolean(error)}>
      <input ref={field} id={inputId} type="text" role="spinbutton" inputMode="numeric" value={input}
        autoComplete="off" spellCheck={false} aria-valuemin={minQuantity} aria-valuemax={maxQuantity}
        aria-valuenow={withinBounds ? quantity : undefined} aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${hintId} ${errorId}` : hintId}
        onChange={event => update(event.currentTarget.value)} onKeyDown={event => {
          if (event.nativeEvent.isComposing || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
          event.preventDefault();
          step(event.key === 'ArrowUp' ? 1 : -1);
        }} />
      <span className="review-fields-unit" aria-hidden="true">条</span>
      <button type="button" className="review-fields-step" aria-label="减少" title="减少" disabled={atMinimum} onClick={() => step(-1)}>
        <Icon name="minus" size={16} />
      </button>
      <button type="button" className="review-fields-step" aria-label="增加" title="增加" disabled={atMaximum} onClick={() => step(1)}>
        <Icon name="plus" size={16} />
      </button>
    </div>
    <p id={hintId} className="review-fields-hint">{minQuantity}–{maxQuantity} 条，按 ↑/↓ 每次增减 1 条。</p>
    {error && <p id={errorId} className="review-fields-error" role="alert">{error}</p>}
    <div className="review-fields-actions">
      <button type="submit" className="review-button review-fields-primary">应用样例</button>
      <span className="review-fields-applied">已应用 <output aria-label="已应用条数">{applied} 条</output></span>
    </div>
  </form>;
}

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const timeZones = ['Asia/Shanghai', 'America/New_York'] as const;
const timeSegments = ['hour', 'minute'] as const;
const segmentSpecs = {
  hour: { label: '小时', placeholder: '时', max: 23 },
  minute: { label: '分钟', placeholder: '分', max: 59 },
};

type TimeSegment = (typeof timeSegments)[number];
type ReviewSchedule = {
  frequency: 'daily' | 'weekly';
  weekday: (typeof weekdays)[number];
  zone: (typeof timeZones)[number];
  hour: string;
  minute: string;
};

const initialSchedule: ReviewSchedule = {
  frequency: 'daily', weekday: '周一', zone: 'Asia/Shanghai', hour: '09', minute: '00',
};

function timeError(segment: TimeSegment, value: string) {
  const { label, max } = segmentSpecs[segment];
  if (!value) return `请输入${label}。`;
  return /^\d{1,2}$/.test(value) && Number(value) <= max ? '' : `${label}须为 00–${max}。`;
}

function scheduleLabel(schedule: ReviewSchedule) {
  const repeat = schedule.frequency === 'daily' ? '每日' : `每${schedule.weekday}`;
  return `${repeat} ${schedule.hour}:${schedule.minute} ${schedule.zone}`;
}

function TimeFieldCase() {
  const headingId = useId();
  const formTitleId = useId();
  const frequencyName = useId();
  const timeLabelId = useId();
  const errorId = useId();
  const hourField = useRef<HTMLInputElement>(null);
  const minuteField = useRef<HTMLInputElement>(null);
  const segmentFields = { hour: hourField, minute: minuteField };
  const [schedule, setSchedule] = useState(initialSchedule);
  const [saved, setSaved] = useState<ReviewSchedule | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const errors = { hour: timeError('hour', schedule.hour), minute: timeError('minute', schedule.minute) };
  const visibleError = showErrors ? [errors.hour, errors.minute].filter(Boolean).join('') : '';

  function update(change: Partial<ReviewSchedule>) {
    setSchedule(current => ({ ...current, ...change }));
  }

  function onTimeKey(event: KeyboardEvent<HTMLInputElement>, segment: TimeSegment) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      segmentFields[event.key === 'ArrowLeft' ? 'hour' : 'minute'].current?.focus();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = event.key === 'ArrowUp' ? 1 : -1;
      const range = segmentSpecs[segment].max + 1;
      const current = errors[segment] ? (delta > 0 ? range - 1 : 0) : Number(schedule[segment]);
      const next = (current + delta + range) % range;
      update({ [segment]: String(next).padStart(2, '0') });
      const input = event.currentTarget;
      requestAnimationFrame(() => {
        if (document.activeElement === input) input.select();
      });
    }
  }

  function save() {
    if (errors.hour || errors.minute) {
      setShowErrors(true);
      segmentFields[errors.hour ? 'hour' : 'minute'].current?.focus();
      return;
    }

    const accepted = { ...schedule, hour: schedule.hour.padStart(2, '0'), minute: schedule.minute.padStart(2, '0') };
    setSaved(accepted);
    setSchedule(accepted);
    setShowErrors(false);
  }

  function cancel() {
    setSchedule(saved ?? initialSchedule);
    setShowErrors(false);
  }

  return <section className="review-fields-panel review-fields-schedule" aria-labelledby={headingId}>
    <h2 id={headingId}>目标与计划</h2>
    <p className="review-fields-objective">归集开发工具的版本公告和兼容性变更。</p>
    <dl className="review-fields-summary">
      <dt>对话计划</dt>
      <dd>每日 08:30 Asia/Shanghai</dd>
      <dt>已保存样例</dt>
      <dd><output aria-label="已保存样例">{saved ? scheduleLabel(saved) : '尚未保存'}</output></dd>
    </dl>

    <form aria-labelledby={formTitleId} onSubmit={event => {
      event.preventDefault();
      save();
    }}>
      <h3 id={formTitleId}>手动排期样例</h3>
      <div className="review-fields-schedule-row">
        <fieldset className="review-fields-frequency">
          <legend>重复频率</legend>
          <div className="review-fields-frequency-options">
            <label>
              <input type="radio" name={frequencyName} value="daily" checked={schedule.frequency === 'daily'}
                onChange={() => update({ frequency: 'daily' })} />
              <span><Icon name="check" size={12} />每日</span>
            </label>
            <label>
              <input type="radio" name={frequencyName} value="weekly" checked={schedule.frequency === 'weekly'}
                onChange={() => update({ frequency: 'weekly' })} />
              <span><Icon name="check" size={12} />每周</span>
            </label>
          </div>
        </fieldset>
        {schedule.frequency === 'weekly' && <label className="review-fields-choice">
          <span>执行星期</span>
          <select aria-label="执行星期" value={schedule.weekday}
            onChange={event => update({ weekday: event.currentTarget.value as ReviewSchedule['weekday'] })}>
            {weekdays.map(day => <option key={day} value={day}>{day}</option>)}
          </select>
        </label>}
      </div>

      <div className="review-fields-schedule-row">
        <div className="review-fields-clock">
          <span id={timeLabelId}>时间（24 小时制）</span>
          <div className="review-fields-time" role="group" aria-labelledby={timeLabelId} data-invalid={Boolean(visibleError)}>
            {timeSegments.map(segment => <Fragment key={segment}>
              {segment === 'minute' && <span aria-hidden="true">:</span>}
              <input ref={segmentFields[segment]} type="text" inputMode="numeric" maxLength={2}
                autoComplete="off" spellCheck={false} placeholder={segmentSpecs[segment].placeholder}
                aria-label={segmentSpecs[segment].label} aria-invalid={showErrors && errors[segment] ? true : undefined}
                aria-describedby={showErrors && errors[segment] ? errorId : undefined} value={schedule[segment]}
                onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()}
                onChange={event => update({ [segment]: event.currentTarget.value })}
                onKeyDown={event => onTimeKey(event, segment)} />
            </Fragment>)}
          </div>
        </div>
        <label className="review-fields-choice">
          <span>时区（IANA）</span>
          <select aria-label="时区" value={schedule.zone}
            onChange={event => update({ zone: event.currentTarget.value as ReviewSchedule['zone'] })}>
            {timeZones.map(zone => <option key={zone} value={zone}>{zone}</option>)}
          </select>
        </label>
      </div>
      {visibleError && <p id={errorId} className="review-fields-error" role="alert">{visibleError}</p>}
      <div className="review-fields-actions">
        <button type="button" className="review-button" onClick={cancel}>取消</button>
        <button type="submit" className="review-button review-fields-primary">保存样例</button>
      </div>
    </form>
  </section>;
}

export const numberTimeCases: ReviewCase[] = [
  { entryId: 29, caseId: 'number-field', title: '数值微调框', render: () => <NumberFieldCase /> },
  { entryId: 30, caseId: 'time-field', title: '分段时间输入', render: () => <TimeFieldCase /> },
];
