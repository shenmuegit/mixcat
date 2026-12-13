import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { projectDirectory, insideProject } from '../src/core/paths.ts';
import { root, nativeBinaries, runNative, existingProject } from './comfy-maintain.mjs';

async function main() {
  const args = process.argv.slice(2);
  if (args.some((arg) => !['--native-only', '--early-exit-test'].includes(arg)))
    throw Error('Usage: verify-comfy-native-live [--native-only] [--early-exit-test]');
  if (
    !args.includes('--native-only') &&
    !args.includes('--early-exit-test') &&
    (!process.env.MIXCAT_CODEX || !process.env.MIXCAT_ACCOUNT_ROOT)
  )
    throw Error('Set MIXCAT_CODEX and MIXCAT_ACCOUNT_ROOT to the current official authenticated native runtime.');
  const { desktop, engine } = nativeBinaries();
  const proof = projectDirectory(root, '.runtime', args.includes('--early-exit-test') ? 'm10-negative' : 'm10');
  const project =
    args.includes('--native-only') && !args.includes('--early-exit-test')
      ? existingProject(join(proof, 'p'))
      : projectDirectory(proof, 'p');
  const report = insideProject(
    root,
    join(proof, args.includes('--native-only') ? 'native-video-evidence.json' : 'evidence.json')
  );
  if (args.includes('--early-exit-test')) {
    let pid = 0;
    await new Promise<void>((accept, reject) => {
      const child = spawn(engine, ['--workbench'], {
        cwd: root,
        env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      pid = child.pid ?? 0;
      let stderr = '';
      child.stderr.on('data', (data) => {
        stderr += data;
      });
      child.once('error', reject);
      child.once('close', (code) =>
        code === 1 && /root.*required|Usage:/i.test(stderr)
          ? accept()
          : reject(Error('Real Rust engine did not fail before readiness.'))
      );
    });
    const server = createServer();
    await new Promise<void>((accept, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', accept);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Cannot reserve a negative loopback endpoint.');
    await new Promise<void>((accept, reject) => server.close((error) => (error ? reject(error) : accept())));
    try {
      await runNative(
        desktop,
        ['--verify-comfy-native-live', project, '--early-exit-test'],
        {
          MIXCAT_ENGINE_READY: JSON.stringify({
            type: 'ready',
            pid,
            address: `127.0.0.1:${address.port}`,
            token: '0'.repeat(64),
          }),
        },
        8000
      );
      throw Error('Native desktop accepted an exited engine.');
    } catch (error: any) {
      if (error.exitCode !== 1 || !String(error.stderr).includes('Native Comfy engine request failed:')) throw error;
    }
    const result = { passed: true, earlyExitPassed: true, rustEngine: true, rustDesktop: true, exitedEnginePid: pid };
    writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
    return;
  }
  try {
    const result = await runNative(desktop, ['--verify-comfy-native-live', project, ...args]);
    writeFileSync(report, JSON.stringify(result, null, 2) + '\n');
    console.log(JSON.stringify(result));
  } catch (error) {
    writeFileSync(
      report,
      JSON.stringify({ passed: false, nativeVideoPassed: false, failure: String(error) }, null, 2) + '\n'
    );
    throw error;
  }
}
await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
