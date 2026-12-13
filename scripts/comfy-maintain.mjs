import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { desktopExecutable, bundledEngine } from './desktop-binaries.ts';
import { insideProject } from '../src/core/paths.ts';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const usage =
  'Usage: comfy-maintain PROJECT prepare MANIFEST TAG SHA | PROJECT activate|rollback COMBINATION_ID';
export function maintenanceArgs(args) {
  const [project, operation, target, tag, sha] = args;
  if (!project || !target || !['prepare', 'activate', 'rollback'].includes(operation)) throw Error(usage);
  if (
    operation === 'prepare'
      ? args.length !== 5 || !/^v\d+\.\d+\.\d+$/.test(tag) || !/^[a-f0-9]{40}$/.test(sha)
      : args.length !== 3 || !/^[a-f0-9]{64}$/.test(target)
  )
    throw Error(usage);
  return [
    resolve(project),
    operation,
    operation === 'prepare' ? resolve(target) : target,
    ...(operation === 'prepare' ? [tag, sha] : []),
  ];
}
export function nativeBinaries() {
  if (!isAbsolute(root)) throw Error('Mixcat root must be absolute.');
  insideProject(root, join(root, '.runtime'));
  const desktop = process.env.MIXCAT_DESKTOP_BINARY
    ? insideProject(root, resolve(process.env.MIXCAT_DESKTOP_BINARY))
    : desktopExecutable(root);
  if (!existsSync(desktop)) throw Error('Build the Rust desktop before running Comfy commands.');
  return { desktop, engine: bundledEngine(root, desktop) };
}
export function existingProject(project) {
  const resolved = resolve(project);
  if (!existsSync(join(resolved, '.mixcat/state/workflow.sqlite')))
    throw Error('维护和原生验证只接受已存在的 Mixcat 项目。');
  return realpathSync(resolved);
}
export async function runNative(binary, args, extra = {}, timeoutMs) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Use Node 24+ and build Mixcat first.');
  process.env.NODE_DISABLE_COMPILE_CACHE = '1';
  return new Promise((accept, reject) => {
    const child = spawn(binary, [`--workbench-root=${root}`, ...args], {
      cwd: root,
      env: { ...process.env, MIXCAT_ROOT: root, NODE_DISABLE_COMPILE_CACHE: '1', ...extra },
      windowsHide: true,
      stdio: ['inherit', 'pipe', 'pipe'],
    });
    const timer =
      timeoutMs && args.includes('--early-exit-test')
        ? setTimeout(() => {
            child.kill();
            reject(Error('Native early-exit cleanup hung'));
          }, timeoutMs)
        : undefined;
    let output = '',
      errors = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (String(chunk).includes('KEYBOARD READY:')) process.stderr.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errors += chunk;
      process.stderr.write(chunk);
    });
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0)
        return reject(
          Object.assign(Error(`Native Comfy command failed (${code}): ${errors || output}`), {
            exitCode: code,
            stdout: output,
            stderr: errors,
          })
        );
      for (const line of output.trim().split(/\r?\n/).reverse()) {
        try {
          const result = JSON.parse(line);
          if (result && typeof result === 'object' && (result.operation || result.nativeVideoPassed === true))
            return accept(result);
        } catch {}
      }
      reject(Error('Native Comfy command returned no confirmed JSON result.'));
    });
  });
}
export async function main(args = process.argv.slice(2)) {
  const parsed = maintenanceArgs(args);
  parsed[0] = existingProject(parsed[0]);
  const { desktop } = nativeBinaries();
  const result = await runNative(desktop, ['--comfy-maintenance', ...parsed]);
  console.log(JSON.stringify(result));
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
