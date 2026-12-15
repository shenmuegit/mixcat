import type { DesktopApi } from '../../../../src/shared/types';
import type { PersonalTodo } from '../../../../src/shared/personal-todos';

function check(value: unknown, description: string): asserts value {
  if (!value) throw Error('待办验收失败 · ' + description);
}

async function until<T>(read: () => T | null | undefined | false, description: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  do {
    const result = read();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  throw Error('待办验收超时 · ' + description);
}

function element(selector: string, text?: string) {
  return [...document.querySelectorAll<HTMLElement>(selector)].find(el =>
    el.getClientRects().length && !el.matches(':disabled') && (!text || el.innerText.includes(text)));
}

async function click(selector: string, text?: string) {
  const target = await until(() => element(selector, text), text ?? selector);
  target.click();
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
}

async function input(selector: string, value: string) {
  const field = await until(() => element(selector), selector) as HTMLInputElement;
  field.focus();
  field.select();
  check(document.execCommand(value ? 'insertText' : 'delete', false, value), '录入' + selector);
  await until(() => field.value === value, '输入回读');
  return field;
}

const quick = 'input[aria-label="添加待办"]';
const row = '.todo-row';
const title = '整理例会提纲';
const done = '.todo-sidebar button[aria-label="已完成"]';
const all = '.todo-sidebar button[aria-label="全部待办"]';

async function verifyRetry(api: DesktopApi, scenario: 'failed' | 'lost' | 'replace') {
  const text = { failed: '写入失败后重试', lost: '确认丢失后重试', replace: '另录之前已保存' }[scenario];
  await click('.todo-sidebar button[aria-label="工作"]');
  const field = await input(quick, text);
  const original = api.command;
  try {
    api.command = async envelope => {
      if (envelope.command.type !== 'save_personal_todo') return original(envelope);
      if (scenario !== 'failed') await original(envelope);
      throw Error('待办测试故障');
    };
    field.form!.requestSubmit();
    await until(() => element('.personal-todos [role="alert"]', '待办测试故障'), '保存错误');
    check(field.value === text, '保留输入');
  } finally {
    api.command = original;
  }
  if (scenario === 'replace') {
    await input(quick, '');
    await input(quick, '另录的事项');
  } else {
    await click('.todo-sidebar button[aria-label="学习"]');
  }
  field.form!.requestSubmit();
  await until(() => element(row, scenario === 'replace' ? '另录的事项' : text), '重试后显示待办');
  const result = await api.command({ id: crypto.randomUUID(), command: { type: 'get_personal_todos' } });
  const recorded = result.personalTodos?.filter(t => t.title === text);
  check(recorded?.length === 1 && recorded[0].category === '工作', '保留原事项和分类，重试只写入一次');
  await click(all);
}

async function drag(selector: string, target: string) {
  const source = await until(() => element(selector), selector);
  const destination = await until(() => element(target), target);
  const dataTransfer = new DataTransfer();
  for (const [node, event] of [[source, 'dragstart'], [destination, 'dragover'], [destination, 'drop'], [source, 'dragend']] as const) {
    node.dispatchEvent(new DragEvent(event, { bubbles: true, cancelable: true, dataTransfer }));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  }
}

async function verifyBoard(api: DesktopApi, list: () => Promise<PersonalTodo[]>) {
  const work: PersonalTodo = { id: crypto.randomUUID(), title: '同名例会', status: 'todo', category: '工作', priority: null, dueDate: null };
  const study: PersonalTodo = { ...work, id: crypto.randomUUID(), category: '学习' };
  for (const item of [work, study]) {
    await api.command({ id: crypto.randomUUID(), command: { type: 'save_personal_todo', item } });
  }
  // Produce an ordinary UI write so the list also includes both seeded rows.
  (await input(quick, '看板筛选对照')).form!.requestSubmit();
  await until(() => element(row, work.title), '加载同名待办');
  await click('.todo-sidebar button[aria-label="工作"]');
  const search = await input('input[aria-label="搜索待办"]', '同名');
  await click('.todo-tabs button', '看板');
  const card = `.todo-ticket[data-id="${work.id}"]`;
  await until(() => element(card), '工作卡片');
  check(search.value === '同名' && document.querySelectorAll('.todo-ticket').length === 1, '保留搜索和分类');
  await drag(card, '.todo-lane[data-lane="P1"]');
  await until(() => element('.todo-lane[data-lane="P1"] ' + card), '拖动优先级');
  const saved = (await list()).find(t => t.id === work.id);
  check(saved?.priority === 'P1' && saved.category === '工作' && saved.status === 'todo' && saved.dueDate === null, '只改动优先级');
  await click('button[aria-label="清空待办搜索"]');
  await click(all);
  await click('.todo-tabs button', '看板');
  await click('.todo-board-controls button', '进行状态');
  const count = () => Number(document.querySelector(all + ' small')?.textContent);
  const pending = count();
  await drag(card, '.todo-lane[data-lane=done]');
  await until(() => element('.todo-lane[data-lane=done] ' + card), '标记完成');
  check(count() === pending - 1, '完成计数');
  await drag(card, '.todo-lane[data-lane=doing]');
  await until(() => element('.todo-lane[data-lane=doing] ' + card), '恢复进行中');
  const items = await list();
  check(count() === pending && items.find(t => t.id === work.id)?.status === 'doing', '恢复未完成计数');
  const other = items.find(t => t.id === study.id);
  check(other?.priority === null && other.status === 'todo' && other.category === '学习', '同名待办保持不变');
  await click('.todo-tabs button', '清单');
}

async function verifyCalendar(list: () => Promise<PersonalTodo[]>) {
  const name = '月历改期测试';
  const start = await until(() => element('.todo-mini button[data-date$="-12"]'), '小月历');
  const date = start.dataset.date!;
  const next = date.slice(0, -2) + '13';
  start.click();
  (await input(quick, name)).form!.requestSubmit();
  await until(() => element(row, name), '从指定日期新增');
  const before = (await list()).find(t => t.title === name);
  check(before?.dueDate === date, '新增带入所选日期');
  await click(all);
  await click('.todo-tabs button', '日历');
  const event = `.todo-event[data-id="${before.id}"]`;
  const day = (day: string) => `.todo-day[data-date="${day}"]`;
  await drag(event, day(next));
  await until(() => element(day(next) + ' ' + event), '移动到次日');
  const after = (await list()).find(t => t.id === before.id);
  check(JSON.stringify(after) === JSON.stringify({ ...before, dueDate: next }), '只修改日期');
  await click(event);
  await click('.todo-dialog button', '取消');
  await click(day(date) + ' .todo-date');
  const due = await until(() => element('.todo-dialog input[type=date]'), '月历预填日期') as HTMLInputElement;
  check(due.value === date, '空白日带入日期');
  await click('.todo-dialog button', '取消');
  await click(event);
  const edit = await until(() => element('.todo-dialog input[type=date]'), '日期编辑');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(edit, '');
  edit.dispatchEvent(new Event('change', { bubbles: true }));
  await click('.todo-dialog button[type=submit]');
  await until(() => !element(event), '移除日历事件');
  await click('.todo-tabs button', '清单');
  await until(() => element('.todo-group[aria-label="无截止日期"] ' + row, name), '无日期仍可见');
}

// Runs in the native verification workbench only, with the same engine across launches.
export async function verifyPersonalTodos(api: DesktopApi, step: 'open' | 'reopen') {
  await click('.icon-rail button[aria-label="待办"]');
  const list = async () => {
    const reply = await api.command({ id: crypto.randomUUID(), command: { type: 'get_personal_todos' } });
    check(reply.personalTodos, '引擎列表');
    return reply.personalTodos;
  };
  if (step === 'reopen') {
    await click(done);
    await until(() => element(row, title), '重开后的已完成项');
    const item = (await list()).find(t => t.title === title && t.status === 'done');
    check(item, '重开后读回原记录');
    return { ok: true, id: item.id };
  }
  const field = await input(quick, title);
  field.form!.requestSubmit();
  await until(() => element(row, title), '快速添加');
  const created = (await list()).find(t => t.title === title);
  check(created && created.dueDate === null && created.status === 'todo', '默认值');
  const selector = `.todo-row[data-id="${created.id}"]`;
  const current = async () => (await list()).find(t => t.id === created.id);
  await click(selector + ' .todo-title');
  const date = await until(() => element('.todo-dialog input[type=date]'), '填写日期');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(date, '2026-12-15');
  date.dispatchEvent(new Event('change', { bubbles: true }));
  for (const [name, value] of [['category', '工作'], ['status', 'doing']]) {
    const select = await until(() => element(`.todo-dialog select[name="${name}"]`), name) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await click('.todo-dialog button[type=submit]');
  await until(() => element(selector, '进行中'), '编辑状态');
  const before = await current();
  check(before?.category === '工作' && before.dueDate === '2026-12-15', '保存分类和日期');
  await click(selector + ' input[type=checkbox]');
  await until(() => !element(selector), '完成后移出清单');
  await click('.todo-notice button', '撤销');
  await until(() => element(selector, '进行中'), '撤销完成');
  check(JSON.stringify(await current()) === JSON.stringify(before), '恢复日期和状态');
  await click(selector + ' .todo-title');
  await click('.todo-dialog button', '删除');
  await until(() => !element(selector), '删除待办');
  const original = api.command;
  try {
    api.command = async envelope => {
      if (envelope.command.type !== 'save_personal_todo') return original(envelope);
      await new Promise(resolve => setTimeout(resolve, 6800));
      throw Error('撤销测试故障');
    };
    await click('.todo-notice button', '撤销');
    await until(() => element('.personal-todos [role="alert"]', '撤销测试故障'), '撤销失败后允许重试');
  } finally {
    api.command = original;
  }
  await click('.todo-notice button', '撤销');
  await until(() => element(selector, '进行中'), '撤销删除');
  check(JSON.stringify(await current()) === JSON.stringify(before), '撤销恢复整条记录');
  await click(selector + ' input[type=checkbox]');
  await until(() => !element(selector), '完成示例');
  await verifyRetry(api, 'failed');
  await verifyRetry(api, 'lost');
  await verifyRetry(api, 'replace');
  await verifyBoard(api, list);
  await verifyCalendar(list);
  return { ok: true, id: created.id, board: true, calendar: true };
}
