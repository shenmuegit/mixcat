import { invoke } from '@tauri-apps/api/core';
import type { DesktopApi } from '../../../src/shared/types';
import type { PanelSnapshot } from '../../../src/shared/panels';

async function wait(condition: () => Promise<boolean>, name: string) {
  const deadline = Date.now() + 12000;
  while (!await condition()) {
    if (Date.now() > deadline) throw Error('原生面板验证超时 ' + name);
    await new Promise(done => setTimeout(done, 80));
  }
}

export async function verifyPanels(api: DesktopApi, projectId: string, sessionId: string, root: string) {
  const fixture = await invoke<{ origin: string; artifact: string } | null>('verification_panel');
  if (!fixture) return;
  const { origin, artifact } = fixture;
  const media = await api.previewAttachment?.(projectId, sessionId, artifact, false);
  if (media?.mime !== 'audio/wav' || !media.url.startsWith('data:audio/wav')) throw Error('音频附件回读失败。');
  const audio = document.createElement('audio');
  audio.controls = true;
  audio.src = media.url;
  document.body.append(audio);
  try {
    await wait(async () => audio.duration === 1, '主界面音频附件');
  } finally {
    audio.remove();
  }
  const scope = { projectId, sessionId };
  const ids: string[] = [];
  const events: PanelSnapshot[] = [];
  const unsubscribe = api.subscribePanels(snapshot => events.push(snapshot));
  const list = () => api.panel({ ...scope, type: 'list' });
  try {
    const { generation } = await api.panel({ ...scope, type: 'bind' });
    if (!generation) throw Error('面板没有绑定到当前会话。');
    const first = await api.panel({ ...scope, type: 'open', target: { type: 'url', url: origin + '/one' } });
    const panelId = first.activePanelId!;
    ids.push(panelId);
    await api.panel({ ...scope, type: 'layout', generation, bounds: { x: 360, y: 128, width: 532, height: 340 } });
    async function title(name: string, stage: string, history?: 'canGoForward' | 'canGoBack') {
      let current: PanelSnapshot['panels'][number] | undefined;
      try {
        await wait(async () => {
          current = (await list()).panels.find(p => p.id === panelId);
          return !!current && !current.loading && current.title === name && (!history || current[history]);
        }, stage);
      } catch (error) {
        throw Error(String(error) + ' ' + JSON.stringify(current));
      }
    }
    await title('Mixcat One', 'open');
    await api.panel({ ...scope, type: 'navigate', panelId, url: origin + '/two' });
    await title('Mixcat Two', 'navigate', 'canGoBack');
    await api.panel({ ...scope, type: 'navigate', panelId, action: 'back' });
    await title('Mixcat One', 'back', 'canGoForward');
    await api.panel({ ...scope, type: 'navigate', panelId, action: 'forward' });
    await title('Mixcat Two', 'forward');
    const eventsReceived = events.some(e => e.panels.some(p => p.title === 'Mixcat Two'));
    if (!eventsReceived) throw Error('没有收到网页面板的标题更新。');
    for (const file of ['panel.html', 'sound.wav','clip.mp4']) {
      const opened = await api.panel({ ...scope, type: 'open', target: { type: 'file', path: root + '/' + file } });
      const id = opened.activePanelId!;
      ids.push(id);
      await wait(() => invoke<boolean>('verification_panel', { id }), file);
    }
    await api.panel({ ...scope, type: 'activate', panelId });
    if ((await list()).activePanelId !== panelId) throw Error('原生面板切换失败。');

  } finally {
    unsubscribe();
    for (const panelId of ids.reverse()) await api.panel({ ...scope, type: 'close', panelId });
    if ((await list()).panels.length) throw Error('面板未完全关闭。');
  }
  await verifyCanvasExport(api);
  return { navigated: true, eventsReceived: true, siblingScript: true, audioMetadata: true, videoPlayback: true, attachment: true, canvasExport: true };
}

async function verifyCanvasExport(api: DesktopApi) {
  if (!api.canvases) throw Error('无法访问画布。');
  await api.canvases({ operation:'create', requestId:crypto.randomUUID(), name:'Desktop canvas' });
  const click = async (selector: string, text = '') => {
    let item: HTMLElement | undefined;
    await wait(async () => {
      item = [...document.querySelectorAll<HTMLElement>(selector)].find(e => e.offsetWidth && e.textContent?.includes(text));
      return !!item;
    }, text || selector);
    item!.click();
  };
  await click('.icon-rail [aria-label="画布"]');
  await click('.excalidraw .App-menu_top__left button');
  await click('.excalidraw [role="menuitem"]', '保存到');
  await click('.excalidraw button[aria-label="保存为文件"]');
  const check = (id: string) => wait(() => invoke<boolean>('verification_panel', { id }), '导出 ' + id);
  await check('excalidraw');
  const png = await new Promise<Blob>((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 16;
    canvas.toBlob(blob => blob ? resolve(blob) : reject(Error('不能生成 PNG。')));
  });
  for (const [extension, data] of [['png',png], ['svg',new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'],{type:'image/svg+xml'})]] as const) {
    const link = document.createElement('a');
    link.download = 'canvas.' + extension;
    link.href = URL.createObjectURL(data);
    try {
      link.click();
      await check(extension);
    } finally {
      URL.revokeObjectURL(link.href);
    }
  }
}
