import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineAutostartPreference } from '../src/renderer/engine-autostart-preference.js';

test('returning to startup settings waits for the pending save before reading the actual system state', async () => {
  let registered = false;
  let completeSave!: (enabled: boolean) => void;
  const pending = new Promise<boolean>(resolve => { completeSave = resolve; });
  const preference = new EngineAutostartPreference(() => ({
    getEngineAutostart: async () => registered,
    async setEngineAutostart(enabled) { await pending; registered = enabled; return registered; },
  }));
  const saving = preference.save(true);
  const returning = preference.read();
  completeSave(true);
  assert.equal(await saving, true);
  assert.equal(await returning, true);
});

test('a failed pending save still allows the returning settings page to read the actual registration', async () => {
  let rejectSave!: (error: Error) => void;
  const pending = new Promise<boolean>((_, reject) => { rejectSave = reject; });
  const preference = new EngineAutostartPreference(() => ({
    getEngineAutostart: async () => false,
    setEngineAutostart: () => pending,
  }));
  const saving = preference.save(true);
  const returning = preference.read();
  const settled = Promise.allSettled([saving, returning]);
  rejectSave(new Error('系统拒绝登记'));
  const [saved, refreshed] = await settled;
  assert.equal(saved.status, 'rejected');
  assert.deepEqual(refreshed, { status: 'fulfilled', value: false });
});
