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

async function verifyRetry(api: DesktopApi, committed: boolean) {
  const text = committed ? '确认丢失后重试' : '写入失败后重试';
  const field = await input(quick, text);
  const original = api.command;
  try {
    api.command = async envelope => {
      if (envelope.command.type !== 'save_personal_todo') return original(envelope);
      if (committed) await original(envelope);
      throw Error('待办测试故障');
    };
    field.form!.requestSubmit();
    await until(() => element('.personal-todos [role="alert"]', '待办测试故障'), '保存错误');
    check(field.value === text, '保留输入');
  } finally {
    api.command = original;
  }
  field.form!.requestSubmit();
  await until(() => element(row, text), '重试后显示待办');
  const result = await api.command({ id: crypto.randomUUID(), command: { type: 'get_personal_todos' } });
  check(result.personalTodos?.filter(t => t.title === text).length === 1, '重试只写入一次');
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
  for (const [name, value] of [['category', '工作'], ['status', 'doing']]) {
    const select = await until(() => element(`.todo-dialog select[name="${name}"]`), name) as HTMLSelectElement;
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  await click('.todo-dialog button[type=submit]');
  await until(() => element(selector, '进行中'), '编辑状态');
  const before = await current();
  check(before?.category === '工作', '保存分类');
  await click(selector + ' input[type=checkbox]');
  await until(() => !element(selector), '完成后移出清单');
  await click('.todo-notice button', '撤销');
  await until(() => element(selector, '进行中'), '撤销完成');
  await click(selector + ' .todo-title');
  await click('.todo-dialog button', '删除');
  await until(() => !element(selector), '删除待办');
  await click('.todo-notice button', '撤销');
  await until(() => element(selector, '进行中'), '撤销删除');
  check(JSON.stringify(await current()) === JSON.stringify(before), '撤销恢复整条记录');
  await click(selector + ' input[type=checkbox]');
  await until(() => !element(selector), '完成示例');
  await verifyRetry(api, false);
  await verifyRetry(api, true);
  return { ok: true, id: created.id };
}
