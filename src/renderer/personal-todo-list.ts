import type { PersonalTodo } from '../shared/personal-todos';

export const categories = ['工作', '学习', '日常'] as const;
export const priorities = ['P0', 'P1', 'P2'] as const;
export const statuses = { todo: '未开始', doing: '进行中', done: '完成' } as const;

export function localDay(date: Date) {
  return [String(date.getFullYear()).padStart(4, '0'), String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')].join('-');
}

export function shiftMonth(day: string, offset: number) {
  const date = new Date(day + 'T12:00:00');
  date.setMonth(date.getMonth() + offset, 1);
  return localDay(date);
}

export function monthDays(day: string) {
  const date = new Date(shiftMonth(day, 0) + 'T12:00:00');
  const month = date.getMonth();
  date.setDate(1 - (date.getDay() + 6) % 7);
  const days: string[] = [];
  do {
    days.push(localDay(date));
    date.setDate(date.getDate() + 1);
  } while (date.getMonth() === month || days.length % 7 !== 0);
  return days;
}

export function newTodo(filter: string, today: string): Omit<PersonalTodo, 'id'> {
  return {
    title: '', priority: null, status: 'todo',
    category: categories.find(category => category === filter) ?? null,
    dueDate: filter === '今日到期' ? today : /^\d{4}-/.test(filter) ? filter : null,
  };
}

export function matchesFilter(item: PersonalTodo, filter: string, today: string) {
  if (item.status === 'done') return filter === '已完成';
  switch (filter) {
    case '全部待办': return true;
    case '今日到期': return item.dueDate === today;
    case '已逾期': return item.dueDate !== null && item.dueDate < today;
    default: return item.category === filter || item.dueDate === filter;
  }
}

function byDate(a: PersonalTodo, b: PersonalTodo) {
  return (a.dueDate ?? '').localeCompare(b.dueDate ?? '') || (a.priority ?? 'Z').localeCompare(b.priority ?? 'Z');
}

export function groupTodos(items: PersonalTodo[], today: string): Map<string, PersonalTodo[]> {
  const groups = new Map<string, PersonalTodo[]>([
    ['已逾期', []], ['今日到期', []], ['接下来', []], ['无截止日期', []],
  ]);
  for (const item of items) {
    if (item.status === 'done') continue;
    const group = !item.dueDate ? '无截止日期' : item.dueDate < today ? '已逾期'
      : item.dueDate === today ? '今日到期' : '接下来';
    groups.get(group)!.push(item);
  }
  for (const [key, rows] of groups) {
    if (!rows.length) groups.delete(key);
    else rows.sort(byDate);
  }
  return groups;
}
