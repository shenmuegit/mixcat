import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  const [desktop, renderer] = await Promise.all([
    build({
      absWorkingDir: root, entryPoints: ['src/desktop/boardui-review.ts'], outfile: join(appPath, 'main.cjs'),
      bundle: true, platform: 'node', format: 'cjs', target: 'node24', external: ['electron'], metafile: true, write: false,
    }),
    build({
      absWorkingDir: root, entryPoints: [rendererRoot + 'main.tsx'], outfile: join(appPath, 'renderer.js'),
      bundle: true, platform: 'browser', target: 'es2023', jsx: 'automatic', metafile: true, write: false,
      loader: { '.jpg': 'dataurl' },
      define: { REVIEW_ENTRIES: JSON.stringify(entries), 'process.env.NODE_ENV': '"production"' },
    }),
  ]);
  const inputs = [desktop, renderer].map(result => Object.keys(result.metafile.inputs).map(input => input.replaceAll('\\', '/')));
  const [desktopInputs, rendererInputs] = inputs;
  const externalImports = result => [...new Set(Object.values(result.metafile.outputs).flatMap(output =>
    output.imports.filter(item => item.external).map(item => item.path)))];
  const desktopImports = externalImports(desktop);
  const rendererImports = externalImports(renderer);
  const unsafe = [...desktopInputs.filter(input => input.startsWith('src/') && input !== 'src/desktop/boardui-review.ts'),
    ...rendererInputs.filter(input => input.startsWith('src/') && !input.startsWith(rendererRoot)
      && !['src/renderer/Icon.tsx', 'src/renderer/PixelIcon.tsx', 'src/renderer/theme.css', 'src/renderer/Dialog.tsx',
        'src/renderer/ImageAttachmentPreview.tsx', 'src/renderer/ImageAttachmentPreview.css',
        'src/renderer/AccountAccessCard.tsx', 'src/renderer/AccountAccessCard.css',
        'src/renderer/NodeAvatar.tsx', 'src/renderer/NodeAvatar.css', 'src/renderer/ConversationProcess.tsx',
        'src/renderer/workspace-disclosure.ts', 'src/shared/native-records.ts',
        'src/renderer/CopyNoticeStack.tsx', 'src/renderer/CopyNoticeStack.css',
        'src/renderer/ReviewCount.tsx', 'src/renderer/ReviewCount.css'].includes(input)),
    ...desktopImports.filter(name => !['electron', 'node:fs', 'node:path'].includes(name)), ...rendererImports];
  if (unsafe.length) throw new Error(`评审包包含非评审代码：${unsafe.join(', ')}`);
  const artifacts = [...desktop.outputFiles, ...renderer.outputFiles];
  const publishedNames = new Set(artifacts.map(file => basename(file.path)));
  if (!['main.cjs', 'renderer.js', 'renderer.css'].every(name => publishedNames.has(name))) throw new Error('评审构建缺少启动文件。');
  projectDirectory(reviewRoot, buildName);
  for (const file of artifacts) {
    writeFileSync(insideProject(appPath, file.path), file.contents);
  }
  copyFileSync(join(root, rendererRoot, 'index.html'), insideProject(appPath, join(appPath, 'index.html')));
  writeFileSync(insideProject(appPath, join(appPath, 'bundle-inputs.json')), JSON.stringify({
    desktop: desktopInputs, renderer: rendererInputs, desktopImports, rendererImports,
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
  const main = insideProject(appPath, join(appPath, 'main.cjs'));
  if (!existsSync(main)) throw new Error('评审构建不完整，请重新构建。');
  const profile = name => projectDirectory(reviewRoot, 'profile', name);
  const temporary = profile('temp');
  const { default: electron } = await import('electron');
  const env = { ...process.env, TEMP: temporary, TMP: temporary, APPDATA: profile('appdata'), LOCALAPPDATA: profile('localappdata') };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [main], { cwd: appPath, env, stdio: 'inherit', windowsHide: true });
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', code => { process.exitCode = code ?? 1; });
} else {
  throw new Error('用法 node scripts/boardui-review.mjs --build 或 --start');
}
