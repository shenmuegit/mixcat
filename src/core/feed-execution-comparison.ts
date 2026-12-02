import { z } from 'zod';
import type { FeedExecutionComparison, FeedExecutionDay, FeedExecutionRun, FeedExecutionWeek } from '../shared/feed.js';
import { localScheduleDate } from './feed-scheduler.js';
import type { FeedStore } from './feed-store.js';

const timestamp = z.iso.datetime({ offset: true });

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
    const createdAt = timestamp.safeParse(collection.created_at);
    if (!createdAt.success) continue;
    const date = localScheduleDate(createdAt.data, timeZone);
    if (!coverageStart || date < coverageStart) coverageStart = date;
  }

  const runsByDate = new Map<string, FeedExecutionRun[]>();
  // The coarse UTC bound leaves room for every IANA offset. Local dates perform the exact bucketing.
  const rows = store.db.prepare(`WITH executions AS (
    SELECT r.id, json_extract(c.body, '$.name') AS collection_name,
      json_extract(r.body, '$.trigger') AS trigger, json_extract(r.body, '$.status') AS status,
      coalesce(json_extract(r.body, '$.nativeStartedAt'), json_extract(r.body, '$.startedAt')) AS started_at
    FROM feed_runs r JOIN feed_collections c ON c.id = r.collection_id
    WHERE json_extract(c.body, '$.deletedAt') IS NULL
      AND json_extract(r.body, '$.trigger') IN ('collect', 'schedule', 'catchup', 'research')
      AND json_extract(r.body, '$.status') NOT IN ('queued', 'waiting_account', 'cancelled', 'steered')
      AND json_type(r.body, '$.turnId') = 'text' AND length(trim(json_extract(r.body, '$.turnId'))) > 0
      AND coalesce(json_extract(r.body, '$.dispatchState'), 'acknowledged') = 'acknowledged'
  ) SELECT * FROM executions WHERE julianday(started_at) BETWEEN julianday(?) AND julianday(?)
    ORDER BY julianday(started_at) DESC, id`).all(shiftDay(previousMonday, -1), now);

  for (const row of rows) {
    const at = timestamp.safeParse(row.started_at);
    if (!at.success) continue;
    const date = localScheduleDate(at.data, timeZone);
    if (date < previousMonday || date > today) continue;
    const run: FeedExecutionRun = { id: String(row.id), collectionName: String(row.collection_name),
      startedAt: new Date(at.data).toISOString(), trigger: row.trigger as FeedExecutionRun['trigger'], status: row.status as FeedExecutionRun['status'] };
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

  return { timeZone, today, collectionCount: collections.length, weeks: [week(monday), week(previousMonday)] };
}
