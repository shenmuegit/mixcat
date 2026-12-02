import assert from 'node:assert/strict';
import test from 'node:test';
import { distinctMetricRecords, totalMetricPoints, type ReviewMetric } from '../src/renderer/boardui-review/metrics-data.js';
import { localTimeFormatter } from '../src/renderer/boardui-review/cases/review-dates.js';

test('review series distinguish a recorded zero from missing or unavailable readings', () => {
  const metric: ReviewMetric = {
    name: '运行次数', unit: '次', timeZone: 'Asia/Shanghai', range: { start: '2026-11-01', end: '2026-11-07' },
    source: '固定运行记录', points: [{ id: 'day-1', value: 0 }, { id: 'day-2', value: null }],
  };
  assert.equal(totalMetricPoints(metric.points), 0);
  assert.equal(totalMetricPoints(metric.points.slice(1)), null);
  assert.equal(totalMetricPoints([{ id: 'invalid', value: Infinity }]), null);
  assert.equal(totalMetricPoints([]), null);
});

test('review totals and the record details share identities across local midnight', () => {
  const records = [
    { id: 'first', instant: '2026-11-24T15:59:00Z', value: 1 },
    { id: 'first', instant: '2026-11-24T15:59:00Z', value: 1 },
    { id: 'second', instant: '2026-11-24T16:01:00Z', value: 1 },
  ] as const;
  const details = distinctMetricRecords(records);
  assert.deepEqual(details.map(record => record.id), ['first', 'second']);
  assert.equal(totalMetricPoints(records), details.length);
  const local = localTimeFormatter('Asia/Shanghai');
  assert.deepEqual(details.map(record => local(record.instant).date), ['2026-11-24', '2026-11-25']);
});
