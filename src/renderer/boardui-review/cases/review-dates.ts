function utcDay(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function isDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = utcDay(value);
  return Number.isFinite(date.getTime()) && dateKey(date) === value;
}

export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export function monthEnd(date: string): string {
  const last = utcDay(monthStart(date));
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  return dateKey(last);
}

export function shiftDay(date: string, delta: number): string {
  const next = utcDay(date);
  next.setUTCDate(next.getUTCDate() + delta);
  return next.getUTCFullYear() >= 1 && next.getUTCFullYear() <= 9999 ? dateKey(next) : date;
}

export function shiftMonth(date: string, delta: number): string {
  const next = utcDay(monthStart(date));
  next.setUTCMonth(next.getUTCMonth() + delta);
  if (next.getUTCFullYear() < 1 || next.getUTCFullYear() > 9999) return date;
  next.setUTCDate(Math.min(Number(date.slice(8)), Number(monthEnd(dateKey(next)).slice(8))));
  return dateKey(next);
}

export function calendarWeeks(month: string): (string | null)[][] {
  const firstColumn = (utcDay(month).getUTCDay() + 6) % 7;
  const dayCount = Number(monthEnd(month).slice(8));
  const weekCount = Math.ceil((firstColumn + dayCount) / 7);
  return Array.from({ length: weekCount }, (_, row) => Array.from({ length: 7 }, (_, column) => {
    const day = row * 7 + column - firstColumn + 1;
    return day >= 1 && day <= dayCount ? `${month.slice(0, 7)}-${String(day).padStart(2, '0')}` : null;
  }));
}

type Execution = { name: string; timestamp: string };
type LocalTime = { date: string; time: string; offset: string };

export type LocalExecution = Execution & LocalTime;

export function localTimeFormatter(timeZone: string, timeZoneName: 'shortOffset' | 'longOffset' = 'shortOffset') {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23', timeZoneName,
  });
  return (timestamp: string): LocalTime => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(timestamp)).map(part => [part.type, part.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, offset: parts.timeZoneName };
  };
}

export function localExecutions(executions: Execution[], timeZone: string): LocalExecution[] {
  const formatLocalTime = localTimeFormatter(timeZone);
  return executions.map(execution => ({ ...execution, ...formatLocalTime(execution.timestamp) }));
}

export function executionsBetween(executions: LocalExecution[], start: string, end = start): LocalExecution[] {
  // Classifying the instants in their own timezone keeps both bounds on civil days even across an offset change.
  return start ? executions.filter(execution => execution.date >= start && execution.date <= end) : executions;
}
