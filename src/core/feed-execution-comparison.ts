import { z } from 'zod';
import type { FeedExecutionComparison, FeedExecutionDay, FeedExecutionRun, FeedExecutionWeek } from '../shared/feed.js';
import { feedTimeZoneSchema, localScheduleDate } from './feed-scheduler.js';
import type { FeedStore } from './feed-store.js';

const timestamp = z.iso.datetime({ offset: true });
export const feedExecutionComparisonSchema = z.strictObject({ type: z.literal('get_feed_execution_comparison'), timeZone: feedTimeZoneSchema });

function storedTime(value: unknown): string | null {
  const parsed = timestamp.safeParse(value);
  if (!parsed.success) return null;
  const at = new Date(parsed.data);
  return Number.isFinite(at.getTime()) ? at.toISOString() : null;
}

function shiftDay(date: string, days: number): string {
  const shifted = new Date(date);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export function readFeedExecutionComparison(store: FeedStore, now: string, timeZone: string): FeedExecutionComparison {
  const today = localScheduleDate(now, timeZone);
  const monday = shiftDay(today, -((new Date(today).getUTCDay() + 6) % 7));
  const previousMonday = shiftDay(monday, -7);
  const collections = store.db.prepare(`SELECT json_extract(body, '$.createdAt') AS created_at
    FROM feed_collections WHERE json_extract(body, '$.deletedAt') IS NULL`).all();
  let coverageStart: string | undefined;
  for (const collection of collections) {
    const createdAt = storedTime(collection.created_at);
    if (!createdAt) continue;
    const date = localScheduleDate(createdAt, timeZone);
    if (!coverageStart || date < coverageStart) coverageStart = date;
  }

  const runsByDate = new Map<string, FeedExecutionRun[]>();
  let unknownStartCount = 0;
  const nowUtc = new Date(now).toISOString();
  // The UTC bound leaves room for IANA offsets. Local dates determine the exact bucket.
  // Agent receipt keys are [collectionId, runId, requestId]. The key range uses the primary index.
  const rows = store.db.prepare(`WITH executions AS (
    SELECT r.id, json_extract(c.body, '$.name') AS collection_name,
      json_extract(r.body, '$.trigger') AS trigger, json_extract(r.body, '$.status') AS status,
      json_extract(r.body, '$.nativeStartedAt') AS native_started_at, json_extract(r.body, '$.startedAt') AS reserved_at,
      json_extract(r.body, '$.startConfirmedAt') AS start_confirmed_at, json_extract(r.body, '$.completedAt') AS completed_at
    FROM feed_runs r JOIN feed_collections c ON c.id = r.collection_id
    WHERE json_extract(c.body, '$.deletedAt') IS NULL
      AND (json_extract(r.body, '$.trigger') IN ('collect', 'schedule', 'catchup', 'research')
        OR (json_extract(r.body, '$.trigger') = 'message' AND EXISTS (
          SELECT 1 FROM feed_receipts result
          WHERE result.key >= json_array(r.collection_id, r.id, '') AND result.key < json_array(r.collection_id, r.id)
            AND json_extract(result.response, '$.outcome') IN ('new', 'duplicate', 'suppressed_deleted')
        )))
      AND json_extract(r.body, '$.status') NOT IN ('queued', 'waiting_account', 'cancelled', 'steered')
      AND json_type(r.body, '$.turnId') = 'text' AND length(trim(json_extract(r.body, '$.turnId'))) > 0
      AND coalesce(json_extract(r.body, '$.dispatchState'), 'acknowledged') = 'acknowledged'
  ) SELECT * FROM executions
    WHERE julianday(native_started_at) BETWEEN julianday($start) AND julianday($now)
      OR (julianday(native_started_at) IS NULL
        AND coalesce(julianday(reserved_at), julianday($now)) <= julianday($now)
        AND coalesce(julianday(start_confirmed_at), julianday(completed_at), julianday($now)) >= julianday($start))
    ORDER BY julianday(coalesce(native_started_at, reserved_at)) DESC, id`).iterate({ $start: shiftDay(previousMonday, -1), $now: nowUtc });

  for (const row of rows) {
    const at = storedTime(row.native_started_at);
    let date: string;
    if (at) {
      if (at > nowUtc) continue;
      date = localScheduleDate(at, timeZone);
    } else {
      const reserved = storedTime(row.reserved_at);
      const confirmed = storedTime(row.start_confirmed_at) ?? storedTime(row.completed_at);
      const firstPossibleDay = reserved && localScheduleDate(reserved, timeZone);
      const lastPossibleDay = confirmed && localScheduleDate(confirmed, timeZone);
      if ((reserved && reserved > nowUtc) || (lastPossibleDay && lastPossibleDay < previousMonday)) continue;
      if (!reserved || !confirmed || reserved > confirmed || !firstPossibleDay || firstPossibleDay !== lastPossibleDay) {
        unknownStartCount++;
        continue;
      }
      date = firstPossibleDay;
    }
    if (date < previousMonday || date > today) continue;
    const run: FeedExecutionRun = { id: String(row.id), collectionName: String(row.collection_name),
      startedAt: at, trigger: row.trigger as FeedExecutionRun['trigger'], status: row.status as FeedExecutionRun['status'] };
    const runs = runsByDate.get(date);
    if (runs) runs.push(run);
    else runsByDate.set(date, [run]);
  }

  function week(start: string): FeedExecutionWeek {
    let total: number | null = null;
    const days = Array.from({ length: 7 }, (_, offset): FeedExecutionDay => {
      const date = shiftDay(start, offset);
      const runs = runsByDate.get(date) ?? [];
      if (date > today) return { date, state: 'future', count: null, runs };
      if (!runs.length && (!coverageStart || date < coverageStart)) return { date, state: 'missing', count: null, runs };
      total = (total ?? 0) + runs.length;
      return { date, state: 'known', count: runs.length, runs };
    });
    return { start, end: days[6].date, total, days };
  }

  return { generation: store.generation, revision: store.revision, timeZone, today, collectionCount: collections.length, unknownStartCount, weeks: [week(monday), week(previousMonday)] };
}
