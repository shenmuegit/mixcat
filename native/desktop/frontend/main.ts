import { invoke } from '@tauri-apps/api/core';
import { createDesktopApi } from '../../../src/renderer/desktop-api';

async function openWorkbench() {
  const verifying = await invoke<boolean>('verification_enabled');
  const fixture = verifying && !await invoke<boolean>('engine_connected');
  const phase = verifying ? await invoke<string | null>('verification_engine_phase') : null;
  const review = fixture && phase === 'review' ? await import('./acceptance/review') : null;
  window.mixcat = review ? review.createReviewFixtureApi()
    : fixture ? (await import('./workbench-fixture')).createWorkbenchFixtureApi() : createDesktopApi();
  await import('../../../src/renderer/main');
  if (!verifying) return;
  let report;
  try {
    if (fixture) {
      const checks = await import('./verify-workbench');
      const workbench = await checks.verifyWorkbench();
      report = review ? { ...workbench, review: await review.verifyReview() }
        : { ...workbench, startup: await checks.verifyStartupSettings() };
    }
    else {
      report = await (await import('./verify-engine-workbench')).verifyEngineWorkbench(window.mixcat, phase);
    }
  } catch (error) {
    report = { ok: false, error: String(error) };
  }
  await invoke('complete_verification', { report });
}
void openWorkbench().catch(error => { document.title = 'Mixcat — ' + String(error); console.error(error); });
