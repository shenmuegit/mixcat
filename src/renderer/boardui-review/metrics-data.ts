export interface ReviewMetricPoint {
  id: string;
  value: number | null;
}

export interface ReviewMetric {
  name: string;
  unit: string;
  timeZone: string;
  range: { start: string; end: string };
  source: string;
  limit?: number;
  points: readonly ReviewMetricPoint[];
}

export function distinctMetricRecords<T extends { id: string }>(records: readonly T[]): T[] {
  const distinct = new Map<string, T>();
  for (const record of records) {
    if (!distinct.has(record.id)) distinct.set(record.id, record);
  }
  return [...distinct.values()];
}

export function totalMetricPoints(points: readonly ReviewMetricPoint[]): number | null {
  let total: number | null = null;
  for (const { value } of distinctMetricRecords(points)) {
    if (value !== null && Number.isFinite(value)) total = (total ?? 0) + value;
  }
  return total;
}
