import { invoke } from '@tauri-apps/api/core';
import { createWorkbenchFixtureApi } from './workbench-fixture';
import { verifyWorkbench } from './verify-workbench';

window.mixcat = createWorkbenchFixtureApi();
async function openWorkbench() {
  await import('../../../src/renderer/main');
  if (!await invoke<boolean>('verification_enabled')) return;
  let report;
  try {
    report = await verifyWorkbench();
  } catch (error) {
    report = { ok: false, error: String(error) };
  }
  await invoke('complete_verification', { report });
}
void openWorkbench().catch(error => { document.title = 'Mixcat — ' + String(error); console.error(error); });
