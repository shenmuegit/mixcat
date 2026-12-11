import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { projectDirectory } from '../src/core/paths.js';
import { stageWindowsCefRuntime } from '../scripts/tauri-cef-runtime.js';

const workspace = process.cwd();
const fixtures = projectDirectory(workspace, '.runtime', 'migration-task1', 'cef-staging-tests');
const archiveName = 'cef_binary_154.0.34+g14c5a08+chromium-154.0.8037.98_windows64_minimal.tar.bz2';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(fixtures, 'stage-'));
  t.after(() => rmSync(root, { recursive: true }));
  const cefPath = join(root, 'cef');
  const versionDirectory = join(cefPath, '154.0.34');
  const distribution = join(versionDirectory, 'cef_windows_x86_64');
  const targetDir = join(root, 'target', 'release');
  mkdirSync(join(distribution, 'locales'), { recursive: true });
  mkdirSync(join(distribution, 'include'), { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  const lockFile = join(root, 'Cargo.lock');
  writeFileSync(lockFile, '[[package]]\nname = "cef"\nversion = "154.5.0+154.0.34"\n\n[[package]]\nname = "cef-dll-sys"\nversion = "154.5.0+154.0.34"\n');
  for (const file of [
    'libcef.dll', 'chrome_elf.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll',
    'vk_swiftshader.dll', 'vulkan-1.dll', 'vk_swiftshader_icd.json', 'icudtl.dat',
    'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
    'v8_context_snapshot.bin', 'CREDITS.html', 'libcef.lib', 'CMakeLists.txt',
    'locales/en-US.pak', 'locales/zh-CN.pak', 'include/cef_api.h',
  ]) writeFileSync(join(distribution, file), 'fixture ' + file);
  const archive = join(versionDirectory, archiveName);
  const code = [
    'import io,sys,tarfile',
    'with tarfile.open(sys.argv[1],"w:bz2") as archive:',
    ' data=b"CEF redistribution license fixture"',
    ' member=tarfile.TarInfo(sys.argv[2]+"/LICENSE.txt")',
    ' member.size=len(data)',
    ' archive.addfile(member,io.BytesIO(data))',
  ].join('\n');
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c', code, archive, archiveName.replace(/\.tar\.bz2$/, '')]);
  const metadata = {
    type: 'minimal', name: archiveName,
    sha1: createHash('sha1').update(readFileSync(archive)).digest('hex'),
  };
  writeFileSync(join(distribution, 'archive.json'), JSON.stringify(metadata));
  return { root, cefPath, targetDir, lockFile, distribution, archive, architecture: 'x64' };
}

test('CEF staging supplies locked Windows runtime, resources, locales and redistribution notices', async t => {
  const f = fixture(t);
  const result = await stageWindowsCefRuntime(f);
  assert.equal(result.cefVersion, '154.0.34');
  assert.equal(result.chromiumVersion, '154.0.8037.98');
  for (const name of ['libcef.dll', 'chrome_elf.dll', 'resources.pak', 'icudtl.dat', 'v8_context_snapshot.bin', 'locales/en-US.pak', 'locales/zh-CN.pak', 'CREDITS.html'])
    assert.equal(readFileSync(join(f.targetDir, name), 'utf8'), 'fixture ' + name);
  assert.equal(readFileSync(join(f.targetDir, 'LICENSE.txt'), 'utf8'), 'CEF redistribution license fixture');
  assert.equal(existsSync(join(f.targetDir, 'include')), false);
  assert.equal(existsSync(join(f.targetDir, 'libcef.lib')), false);
  assert.equal(existsSync(join(f.targetDir, 'CMakeLists.txt')), false);
});

test('CEF staging rejects a distribution that differs from the Cargo lock before copying', async t => {
  const f = fixture(t);
  const path = join(f.distribution, 'archive.json');
  const metadata = JSON.parse(readFileSync(path, 'utf8'));
  metadata.name = metadata.name.replace('154.0.34+', '154.0.35+');
  writeFileSync(path, JSON.stringify(metadata));
  await assert.rejects(stageWindowsCefRuntime(f), /locked CEF version/);
  assert.deepEqual(readdirSync(f.targetDir), []);
});

test('CEF staging rejects a checksum mismatch before copying runtime files', async t => {
  const f = fixture(t);
  writeFileSync(f.archive, 'corrupt download');
  await assert.rejects(stageWindowsCefRuntime(f), /checksum/);
  assert.deepEqual(readdirSync(f.targetDir), []);
});

test('CEF staging rejects an incomplete runtime before copying any file', async t => {
  const f = fixture(t);
  rmSync(join(f.distribution, 'chrome_elf.dll'));
  await assert.rejects(stageWindowsCefRuntime(f), /chrome_elf\.dll/);
  assert.deepEqual(readdirSync(f.targetDir), []);
});

test('CEF staging refuses linked runtime directories and output outside the project', async t => {
  const f = fixture(t);
  const other = mkdtempSync(join(fixtures, 'other-'));
  t.after(() => rmSync(other, { recursive: true }));
  await assert.rejects(stageWindowsCefRuntime({ ...f, targetDir: other }), /所属项目/);
  rmSync(join(f.distribution, 'locales'), { recursive: true });
  writeFileSync(join(other, 'en-US.pak'), 'other project data');
  symlinkSync(other, join(f.distribution, 'locales'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(stageWindowsCefRuntime(f), /符号链接|目录联接/);
  assert.deepEqual(readdirSync(f.targetDir), []);
  assert.equal(readFileSync(join(other, 'en-US.pak'), 'utf8'), 'other project data');
});
