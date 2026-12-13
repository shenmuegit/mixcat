import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
test('native callback evaluation returns synchronous JavaScript failures as explicit errors', () => {
  const evaluate = vm.runInNewContext(readFileSync('native/desktop/src/maintenance/evaluate.js', 'utf8'));
  const passed = evaluate('({identity:"owned",value:7})');
  assert.equal(passed.ok, true);
  assert.equal(passed.value?.identity, 'owned');
  assert.equal(passed.value?.value, 7);
  const refused = evaluate('throw Error("unsaved native input")');
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'unsaved native input');
});
