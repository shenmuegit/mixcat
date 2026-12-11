import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { insideProject, projectDirectory } from '../src/core/paths.ts';

interface StagingOptions {
  root: string;
  cefPath: string;
  targetDir: string;
  lockFile: string;
  architecture?: string;
}

const runtimeFiles = [
  'libcef.dll', 'chrome_elf.dll', 'd3dcompiler_47.dll', 'dxcompiler.dll', 'dxil.dll',
  'vk_swiftshader.dll', 'vulkan-1.dll', 'vk_swiftshader_icd.json', 'icudtl.dat',
  'resources.pak', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
  'v8_context_snapshot.bin', 'CREDITS.html',
];

function lockedPackage(text: string, name: string): string {
  const packages = text.split('[[package]]').filter(section =>
    new RegExp('^name = "' + name + '"$', 'm').test(section));
  const version = packages.length === 1 && /^version = "([^"]+)"$/m.exec(packages[0])?.[1];
  if (!version) throw Error('Cargo.lock must contain one locked ' + name + ' package.');
  return version;
}

function requiredFile(root: string, path: string): string {
  const file = insideProject(root, path);
  let metadata;
  try { metadata = lstatSync(file); } catch { throw Error('Missing required CEF runtime file: ' + relative(root, file)); }
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size === 0)
    throw Error('Invalid required CEF runtime file: ' + relative(root, file));
  return file;
}

/** Stage only the runtime payload from the distribution Cargo already verified. */
export async function stageWindowsCefRuntime(options: StagingOptions) {
  const { root } = options;
  const cefPath = insideProject(root, options.cefPath);
  const targetDir = insideProject(root, options.targetDir);
  const lock = readFileSync(requiredFile(root, options.lockFile), 'utf8');
  const binding = lockedPackage(lock, 'cef');
  if (binding !== lockedPackage(lock, 'cef-dll-sys'))
    throw Error('CEF and cef-dll-sys must resolve to the same locked version.');
  const cefVersion = binding.split('+')[1];
  if (!cefVersion || !/^\d+\.\d+\.\d+$/.test(cefVersion))
    throw Error('The locked CEF binding does not identify a native distribution.');
  const architecture = options.architecture ?? process.arch;
  const platform = architecture === 'x64' ? { directory: 'cef_windows_x86_64', archive: 'windows64' }
    : architecture === 'arm64' ? { directory: 'cef_windows_aarch64', archive: 'windowsarm64' } : null;
  if (!platform) throw Error('Unsupported Windows CEF architecture: ' + architecture);
  const versionDirectory = insideProject(root, join(cefPath, cefVersion));
  const distribution = insideProject(root, join(versionDirectory, platform.directory));
  const metadata = JSON.parse(readFileSync(requiredFile(root, join(distribution, 'archive.json')), 'utf8'));
  const match = /^cef_binary_(\d+\.\d+\.\d+)\+g[0-9a-f]+\+chromium-(\d+\.\d+\.\d+\.\d+)_(windows64|windowsarm64)_minimal\.tar\.bz2$/.exec(metadata.name);
  if (metadata.type !== 'minimal' || !match || match[1] !== cefVersion || match[3] !== platform.archive)
    throw Error('The distribution does not match the locked CEF version and Windows architecture.');
  if (typeof metadata.sha1 !== 'string' || !/^[0-9a-f]{40}$/i.test(metadata.sha1))
    throw Error('The official CEF archive checksum is missing.');
  const archive = requiredFile(root, join(versionDirectory, metadata.name));
  const hash = createHash('sha1');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== metadata.sha1.toLowerCase())
    throw Error('The official CEF archive checksum does not match.');

  const localesDirectory = insideProject(root, join(distribution, 'locales'));
  const locales = readdirSync(localesDirectory).filter(name => /^[a-zA-Z0-9_-]+\.pak$/.test(name));
  if (!locales.includes('en-US.pak')) throw Error('Missing required CEF runtime file: locales/en-US.pak');
  const files = [...runtimeFiles, ...locales.map(name => 'locales/' + name)];
  const copies = files.map(name => ({
    source: requiredFile(root, join(distribution, name)),
    destination: insideProject(root, join(targetDir, name)),
  }));
  const licenseDestination = insideProject(root, join(targetDir, 'LICENSE.txt'));
  const code = [
    'import sys,tarfile',
    'with tarfile.open(sys.argv[1],"r|bz2") as archive:',
    ' for member in archive:',
    '  if member.name == sys.argv[2]+"/LICENSE.txt":',
    '   if not member.isfile(): raise ValueError("CEF license is not a regular file")',
    '   sys.stdout.buffer.write(archive.extractfile(member).read())',
    '   break',
    ' else: raise ValueError("CEF distribution license is missing")',
  ].join('\n');
  const license = execFileSync(process.platform === 'win32' ? 'python' : 'python3', [
    '-B', '-c', code, archive, metadata.name.replace(/\.tar\.bz2$/, ''),
  ], { timeout: 120_000, maxBuffer: 1024 * 1024, windowsHide: true });
  if (!license.length) throw Error('The official CEF distribution license is empty.');

  projectDirectory(root, relative(root, targetDir));
  projectDirectory(root, relative(root, join(targetDir, 'locales')));
  for (const copy of copies) copyFileSync(copy.source, copy.destination);
  writeFileSync(licenseDestination, license);
  return {
    cefVersion, chromiumVersion: match[2], archiveSha1: metadata.sha1,
    distribution: relative(root, distribution), files: [...files, 'LICENSE.txt'],
  };
}
