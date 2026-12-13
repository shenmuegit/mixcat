import { invoke } from '@tauri-apps/api/core';
import { createDesktopApi } from '../../../src/renderer/desktop-api';

async function openWorkbench() {
  const verifying = await invoke<boolean>('verification_enabled');
  const fixture = verifying && !await invoke<boolean>('engine_connected');
  window.mixcat = fixture ? (await import('./workbench-fixture')).createWorkbenchFixtureApi() : createDesktopApi();
  await import('../../../src/renderer/main');
  if (!verifying) return;
  let report;
  try {
    if (fixture) {
      const checks = await import('./verify-workbench');
      report = { ...await checks.verifyWorkbench(), startup: await checks.verifyStartupSettings() };
    }
    else {
      const phase = await invoke<string | null>('verification_engine_phase');
      report = await (await import('./verify-engine-workbench')).verifyEngineWorkbench(window.mixcat, phase);
    }
  } catch (error) {
    report = { ok: false, error: String(error) };
  }
  await invoke('complete_verification', { report });
}
void openWorkbench().catch(error => { document.title = 'Mixcat — ' + String(error); console.error(error); });
