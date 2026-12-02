import { totalMetricPoints, type ReviewMetric } from '../metrics-data';

export const radarQuotaPeriod = {
  timeZone: 'Asia/Shanghai',
  range: { start: '2026-12-02T09:00:00+08:00', end: '2026-12-02T12:00:00+08:00' },
};

export const metricNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

function fixedMetric(id: string, name: string, unit: string, source: string, reading: number, limit?: number): ReviewMetric {
  return { name, unit, source, limit, ...radarQuotaPeriod, points: [{ id, value: reading }] };
}

export function metricReading(metric: ReviewMetric) {
  const value = totalMetricPoints(metric.points);
  const limit = metric.limit !== undefined && Number.isFinite(metric.limit) && metric.limit > 0 ? metric.limit : null;
  return { value, limit, ratio: value !== null && value >= 0 && limit !== null ? value / limit : null };
}

export function metricReadout(metric: ReviewMetric) {
  const { value, limit } = metricReading(metric);
  if (value === null) return '读数未提供';
  const denominator = limit === null ? '' : ` / ${metricNumber.format(limit)}`;
  return `${metricNumber.format(value)}${denominator} ${metric.unit}`;
}

export const radarSeries = [{ id: 'a', name: '节点 A' }, { id: 'b', name: '节点 B' }] as const;
export type RadarSeriesId = (typeof radarSeries)[number]['id'];
export type RadarMode = 'complete' | 'issues';

const radarMeasures = [
  { id: 'materials', name: '材料齐备', unit: '项', source: '资料检查', a: 8, b: 9, total: 10 },
  { id: 'extraction', name: '完成提取', unit: '份', source: '提取回执', a: 18, b: 14, total: 20 },
  { id: 'review', name: '复核通过', unit: '项', source: '复核结果', a: 7, b: 8, total: 10 },
  { id: 'handoff', name: '交接接收', unit: '次', source: '交接回执', a: 4, b: 3, total: 5 },
  { id: 'citations', name: '引用有效', unit: '条', source: '引用检查', a: 12, b: 17, total: 20 },
];

export type RadarAxis = {
  id: string;
  name: string;
  values: Record<RadarSeriesId, { metric: ReviewMetric; ratio: number | null; formula: string }>;
};

export function radarAxes(mode: RadarMode): RadarAxis[] {
  return radarMeasures.map(measure => {
    function axisValue(id: RadarSeriesId) {
      const differentUnit = mode === 'issues' && measure.id === 'extraction';
      const missingLimit = mode === 'issues' && measure.id === 'review';
      const source = differentUnit ? '提取时长回执' : measure.source;
      const value = differentUnit ? (id === 'a' ? 24 : 42) : measure[id];
      const metric = fixedMetric(`radar-${mode}-${id}-${measure.id}`, measure.name,
        differentUnit ? 's' : measure.unit, source, value, differentUnit || missingLimit ? undefined : measure.total);
      const reading = metricReading(metric);
      const ratio = metric.unit === measure.unit && reading.ratio !== null && reading.ratio <= 1 ? reading.ratio : null;
      const formula = differentUnit ? '单位为秒，仅显示原始读数'
        : reading.limit === null ? '分母未提供'
          : ratio === null ? '数值超出比例范围'
            : `${reading.value} ÷ ${reading.limit} × 100% = ${metricNumber.format(ratio * 100)}%`;
      return { metric, ratio, formula };
    }
    return { id: measure.id, name: measure.name, values: { a: axisValue('a'), b: axisValue('b') } };
  });
}

export type QuotaMode = 'single' | 'multiple' | 'exceeded';
const quotaReadings = [
  { id: 'calls', name: '调用次数', unit: '次', source: '本轮调用计数' },
  { id: 'tokens', name: '会话用量', unit: 'token', source: '会话用量回执' },
];

export function quotaMetrics(mode: QuotaMode) {
  return quotaReadings.map(({ id, name, unit, source }, index) => {
    const value = index === 0 ? (mode === 'exceeded' ? 125 : 60) : 50_000;
    const limit = index === 0 ? 100 : mode === 'single' ? undefined : 80_000;
    const metric = fixedMetric(`quota-${mode}-${id}`, name, unit, source, value, limit);
    return { id, metric, ...metricReading(metric) };
  });
}

export type QuotaReading = ReturnType<typeof quotaMetrics>[number];
