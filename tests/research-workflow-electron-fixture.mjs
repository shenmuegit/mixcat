import assert from 'node:assert/strict';

export async function createResearchWorkflow({ click, fill, evaluate, poll }, name, directory) {
  await click('button', '新建项目');
  await poll(() => evaluate("!!document.querySelector('dialog[open][aria-label=新建项目]')"));
  assert.equal(await evaluate("document.querySelector('dialog input[name=template]:checked')?.value"), 'research-analysis');
  await fill('dialog input', name);
  await fill('dialog .input-with-button input', directory);
  await click('dialog .modal-actions button', '创建项目');
  const destination = await poll(() => evaluate(`document.querySelector('dialog[open][aria-label=准备模板能力]') ? 'setup'
    : !document.querySelector('dialog[open]') && document.querySelector('#tab-conversation') ? 'project' : null`));
  if (destination === 'setup') {
    await click('dialog[open][aria-label=准备模板能力] button[aria-label=关闭弹窗]');
    await poll(() => evaluate("!document.querySelector('dialog[open]')"));
  }
  const selected = await evaluate("window.mixcat.command({id:crypto.randomUUID(),command:{type:'snapshot'}}).then(reply=>reply.snapshot.selected)");
  assert.equal(selected.project.name, name);
  assert.equal(selected.project.template, 'research-analysis');
  return selected;
}
