import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { insideProject, projectDirectory } from '../src/core/paths.ts';
import { parseReviewCatalog } from '../src/renderer/boardui-review/catalog.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const reviewRoot = projectDirectory(root, '.runtime', 'boardui-review', 'app');
const pointer = insideProject(reviewRoot, join(reviewRoot, 'current'));
const rendererRoot = 'src/renderer/boardui-review/';
const startup = process.argv[2];

if (startup === '--build') {
  const buildName = `build-${randomUUID()}`;
  const appPath = insideProject(reviewRoot, join(reviewRoot, buildName));
  const spec = readFileSync(join(root, 'docs', 'design', '2026-11-24-boardui-mixcat-design.md'), 'utf8');
  const entries = parseReviewCatalog(spec);
  const renderer = await build({
    absWorkingDir: root, entryPoints: [rendererRoot + 'main.tsx'], outfile: join(appPath, 'renderer.js'),
      bundle: true, platform: 'browser', target: 'es2023', jsx: 'automatic', metafile: true, write: false,
      loader: { '.jpg': 'dataurl' },
      define: { REVIEW_ENTRIES: JSON.stringify(entries), 'process.env.NODE_ENV': '"production"' },
  });
  const rendererInputs = Object.keys(renderer.metafile.inputs).map(input => input.replaceAll('\\', '/'));
  const externalImports = result => [...new Set(Object.values(result.metafile.outputs).flatMap(output =>
    output.imports.filter(item => item.external).map(item => item.path)))];
  const rendererImports = externalImports(renderer);
  const unsafe = [
    ...rendererInputs.filter(input => input.startsWith('src/') && !input.startsWith(rendererRoot)
      && !['src/renderer/Icon.tsx', 'src/renderer/PixelIcon.tsx', 'src/renderer/theme.css', 'src/renderer/Dialog.tsx',
        'src/renderer/ImageAttachmentPreview.tsx', 'src/renderer/ImageAttachmentPreview.css',
        'src/renderer/AccountAccessCard.tsx', 'src/renderer/AccountAccessCard.css',
        'src/renderer/NodeAvatar.tsx', 'src/renderer/NodeAvatar.css', 'src/renderer/ConversationProcess.tsx',
        'src/renderer/workspace-disclosure.ts', 'src/shared/native-records.ts',
        'src/renderer/CopyNoticeStack.tsx', 'src/renderer/CopyNoticeStack.css',
        'src/renderer/ReviewCount.tsx', 'src/renderer/ReviewCount.css'].includes(input)),
    ...rendererImports];
  if (unsafe.length) throw new Error(`评审包包含非评审代码：${unsafe.join(', ')}`);
  const artifacts = renderer.outputFiles;
  const publishedNames = new Set(artifacts.map(file => basename(file.path)));
  if (!['renderer.js', 'renderer.css'].every(name => publishedNames.has(name))) throw new Error('评审构建缺少启动文件。');
  projectDirectory(reviewRoot, buildName);
  for (const file of artifacts) {
    writeFileSync(insideProject(appPath, file.path), file.contents);
  }
  copyFileSync(join(root, rendererRoot, 'index.html'), insideProject(appPath, join(appPath, 'index.html')));
  writeFileSync(insideProject(appPath, join(appPath, 'bundle-inputs.json')), JSON.stringify({
    renderer: rendererInputs, rendererImports,
  }, null, 2));
  const nextPointer = insideProject(reviewRoot, join(reviewRoot, `${buildName}.pointer`));
  writeFileSync(nextPointer, buildName);
  renameSync(nextPointer, pointer);
  console.log(`已构建设计评审，目录含 ${entries.length} 个编号。`);
} else if (startup === '--start') {
  if (!existsSync(pointer)) throw new Error('请先构建设计评审。');
  const buildName = readFileSync(pointer, 'utf8');
  if (!/^build-[a-f0-9-]{36}$/.test(buildName)) throw new Error('评审构建标识无效，请重新构建。');
  const appPath = insideProject(reviewRoot, join(reviewRoot, buildName));
  for (const name of ['index.html', 'renderer.js', 'renderer.css']) {
    if (!existsSync(insideProject(appPath, join(appPath, name)))) throw new Error('评审构建不完整，请重新构建。');
  }
  const { desktopExecutable } = await import('./desktop-binaries.ts');
  const temporary = projectDirectory(reviewRoot, 'profile', 'temp');
  const env = { ...process.env, MIXCAT_ROOT: resolve(root), TEMP: temporary, TMP: temporary, TMPDIR: temporary };
  const child = spawn(desktopExecutable(resolve(root)), ['--boardui-review', buildName], { cwd: root, env, stdio: 'inherit', windowsHide: true });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
} else {
  throw new Error('用法 node scripts/boardui-review.mjs --build 或 --start');
}
