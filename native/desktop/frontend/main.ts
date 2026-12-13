import { invoke } from '@tauri-apps/api/core';
import { createWorkbenchFixtureApi } from './workbench-fixture';
import { verifyWorkbench } from './verify-workbench';
import { createEngineWorkbenchApi } from './engine-workbench';
import { verifyEngineWorkbench } from './verify-engine-workbench';

async function openWorkbench() {
  const connected = await invoke<boolean>('engine_connected');
  window.mixcat = connected ? createEngineWorkbenchApi({
    command: envelope => invoke('engine_command', { envelope }),
    inspect: id => invoke('engine_inspect', { id }),
    poll: cursor => invoke('engine_subscribe', { cursor }),
  }) : createWorkbenchFixtureApi();
  await import('../../../src/renderer/main');
  if (!await invoke<boolean>('verification_enabled')) return;
  let report;
  try {
    const phase = connected ? await invoke<string | null>('verification_engine_phase') : null;
    report = connected ? await verifyEngineWorkbench(window.mixcat, phase) : await verifyWorkbench();
  } catch (error) {
    report = { ok: false, error: String(error) };
  }
  await invoke('complete_verification', { report });
}
void openWorkbench().catch(error => { document.title = 'Mixcat — ' + String(error); console.error(error); });
