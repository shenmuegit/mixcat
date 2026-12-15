import assert from 'node:assert/strict';
import test from 'node:test';
import type { PersonalTodo } from '../src/shared/personal-todos.js';
import { groupTodos, localDay, matchesFilter, monthDays, newTodo, shiftMonth } from '../src/renderer/personal-todo-list.js';

const item: PersonalTodo = { id: 'one', title: '整理例会提纲', status: 'doing',
  dueDate: '2026-12-15', priority: null, category: '工作' };
const today = '2026-12-15';

test('local midnight moves open tasks to overdue without moving finished tasks', () => {
  const items = [item, { ...item, id: 'two', status: 'done' as const }];
  const evening = localDay(new Date(2026, 11, 15, 23, 59));
  const morning = localDay(new Date(2026, 11, 16, 0, 0));
  assert.equal(evening, today);
  assert.equal(morning, '2026-12-16');
  assert.deepEqual([...groupTodos(items, evening)], [['今日到期', [item]]]);
  assert.deepEqual([...groupTodos(items, morning)], [['已逾期', [item]]]);
  assert.equal(items.filter(t => matchesFilter(t, '已逾期', morning)).length, 1);
  assert.equal(items.filter(t => matchesFilter(t, '今日到期', morning)).length, 0);
  assert.equal(items.filter(t => matchesFilter(t, '已完成', morning)).length, 1);
});

test('open todos are grouped and ordered by day then priority, without changing the input', () => {
  const rows = ([null, 'P2', 'P0', 'P1'] as const).map((priority, i) => ({ ...item, id: String(i), priority }));
  const future = { ...item, dueDate: '2026-12-16' };
  const groups = groupTodos([{ ...item, dueDate: null }, { ...item, dueDate: '2026-12-17', priority: 'P0' },
    ...rows, future, { ...item, dueDate: '2026-12-13' }], today);
  assert.deepEqual([...groups.keys()], ['已逾期', '今日到期', '接下来', '无截止日期']);
  assert.deepEqual(groups.get('今日到期')?.map(t => t.priority), ['P0', 'P1', 'P2', null]);
  assert.equal(groups.get('接下来')?.[0], future);
  assert.equal(rows[0].priority, null);
});

test('quick entry uses only the selected date or category and starts uncompleted', () => {
  assert.deepEqual(newTodo('全部待办', today), { title: '', priority: null, category: null, status: 'todo', dueDate: null });
  assert.equal(newTodo('今日到期', today).dueDate, today);
  assert.equal(newTodo('2027-01-02', today).dueDate, '2027-01-02');
  assert.equal(newTodo('学习', today).category, '学习');
  assert.equal(matchesFilter(item, '学习', today), false);
  assert.equal(matchesFilter(item, '工作', today), true);
  assert.equal(matchesFilter(item, today, today), true);
});

test('Monday-based local calendars include leap day and adjacent days across years', () => {
  const leap = monthDays('2024-02-15');
  assert.equal(leap[0], '2024-01-29');
  assert(leap.includes('2024-02-29'));
  assert.equal(leap.at(-1), '2024-03-03');
  const winter = monthDays('2026-12-31');
  assert.equal(winter.at(-1), '2027-01-03');
  assert.equal(shiftMonth('2026-12-31', 1), '2027-01-01');
  assert.equal(shiftMonth('2027-01-01', -1), '2026-12-01');
  assert(monthDays('2027-01-31').includes('2027-02-01'), 'drag from Sunday to next month');
  assert(monthDays('2027-02-01').includes('2027-01-31'), 'drag back from Monday');
});
