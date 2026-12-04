import assert from 'node:assert/strict';
import test from 'node:test';
import { openFeedFixture } from './feed-electron-fixture.mjs';
import { editorText } from './human-review-electron-fixture.mjs';
import { projectDirectory } from '../src/core/paths.ts';

const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
const messages = '.session-scroll';
const firstCopy = '[data-entry-id="source"] button[aria-label="复制消息"]';
const resource = '[data-entry-id="source"] .resource-actions button';
const jumpLatest = '.session-jump-latest';
const notice = '.message-copy-notice:not([data-leaving])';
const closeNotice = 'button[aria-label="关闭通知"]';
const draft = '仍要发送的核对说明';
const editedDraft = `${draft}。`;

for (const template of ['workflow', 'comfyui']) {
  test(`019 keeps the copied message resource reachable in ${template}`, async t => {
    const comfy = template === 'comfyui';
    const projectName = comfy ? '图像工作区通知验收' : '工作流通知验收';
    let project, node;
    const app = await openFeedFixture(t, {
      async prepare(engine, fixture) {
        const result = await engine.command({ type: 'create_project', root: projectDirectory(fixture, template),
          name: projectName, ...(comfy ? { template } : {}) });
        project = result.snapshot.selected.project;
        const state = engine.states.get(project.id);
        node = state.nodes[0];
        if (!comfy) node.name = '核对团队交接材料并整理需要后续复核的工作节点';
        for (let index = 0; index < 48; index++) {
          const first = index === 0;
          state.conversation.push({ id: first ? 'source' : `message-${index}`, seq: index + 1, nodeId: node.id,
            taskId: null, threadId: null, turnId: null, itemId: null, direction: 'output', status: 'completed',
            source: { kind: 'node', nodeId: node.id }, createdAt: new Date(1795161600000 + index * 1000).toISOString(),
            text: first ? '首行核对材料。\n\n请打开资料核对原始记录。' : `正文第 ${index + 1} 行。`,
            content: first ? { type: 'resource_link', name: '打开首条资料', uri: 'https://example.invalid/copy-notice' } : {} });
        }
      },
      ...(comfy ? { comfyWorkspace(command) {
        assert.equal(command.projectId, project.id);
        if (command.type === 'bind') return { generation: 1 };
        if (command.type === 'layout') return null;
        if (command.type === 'runs') return { runs: [] };
        if (command.type === 'close') return null;
        assert.equal(command.request.type, 'summary');
        return { runtime: { status: 'ready' } };
      } } : {}),
    });
    const { click, evaluate, fill, poll, pressKey: key, rpc, screenshot } = app;
    await rpc('Emulation.setFocusEmulationEnabled', { enabled: true });
    await click('.icon-rail button[aria-label="项目"]');
    await click('#sidebar-project-list button,.project-card', projectName);
    await rpc('Emulation.setDeviceMetricsOverride', { width: 880, height: 576, deviceScaleFactor: 1.25, mobile: false });
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await poll(() => evaluate(`innerWidth === 880 && !!${query('.app-shell-compact .session-scroll')}`));
    if (comfy) {
      await poll(() => evaluate(`${query('.comfy-workspace .project-statusbar')}?.textContent.includes('原生画布已就绪')`));
    } else {
      await click(`.react-flow__node[data-id="${node.id}"] h3`);
      await evaluate(`${query('.drawer-resizer')}.focus()`);
      for (let i = 0; i < 5; i++) await key('ArrowRight', 'ArrowRight', 39);
      await poll(() => evaluate(`${query('#node-details-drawer')}.getBoundingClientRect().width === 320`));
    }
    await evaluate(`Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => {
      if (window.holdClipboardWrite) {
        window.holdClipboardWrite = false;
        await new Promise(resolve => { window.releaseClipboardWrite = () => { delete window.releaseClipboardWrite; resolve(); }; });
      }
      if (window.rejectClipboardWrite) throw Error('Clipboard unavailable');
      window.copiedText = text;
    } })`);
    await fill('#task-instruction', draft);
    await evaluate(`${query(messages)}.focus({ preventScroll: true })`);
    await key('End', 'End', 35);
    await poll(() => evaluate(`(() => {
      const scroll = ${query(messages)};
      return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 3;
    })()`));
    await evaluate(`window.jumpAppearance = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        const button = ${query(jumpLatest)};
        if (!button) return;
        observer.disconnect();
        const glyph = button.querySelector('svg');
        resolve({ icon: glyph.dataset.pixelIcon, width: glyph.getBoundingClientRect().width,
          duration: glyph.getAnimations()[0]?.effect.getTiming().duration });
      });
      observer.observe(document.querySelector('.session-jump-slot'), { childList: true });
    }); true`);
    await key('PageUp', 'PageUp', 33);
    await t.test('PX-021 Page Up reveals a 14 px down arrow with a 120 ms entrance', async () => {
      assert.deepEqual(await evaluate('window.jumpAppearance'), { icon: 'arrow-down', width: 14, duration: 120 });
    });
    await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await key('Home', 'Home', 36);
    await poll(() => evaluate(`${query(messages)}.scrollTop === 0`));

    const frame = comfy ? '.comfy-native-frame' : '.canvas-column';
    const geometry = () => evaluate(`(() => {
      const bounds = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { frame: bounds(${JSON.stringify(frame)}), composer: bounds('.node-composer'), messages: bounds(${JSON.stringify(messages)}) };
    })()`);
    const before = await geometry();
    await click(firstCopy);
    await poll(() => evaluate(`${query(notice)}?.textContent.includes('已复制')`));
    assert.equal(await evaluate('window.copiedText'), '首行核对材料。\n\n请打开资料核对原始记录。');
    await t.test('PX-022 and PX-023 show a pixel copy button and immediate static confirmation with reduced motion', async () => {
      const glyphs = await evaluate(`(() => {
        const copy = ${query(firstCopy)}.querySelector('svg');
        const check = ${query(notice)}.querySelector('svg');
        const rect = check.parentElement.getBoundingClientRect();
        return { copy: copy.dataset.pixelIcon, copySize: copy.getBoundingClientRect().width,
          noticeGlyphs: [...check.parentElement.querySelectorAll('svg')].map(icon => [icon.dataset.pixelIcon,
            icon.getAttribute('viewBox'), icon.getBoundingClientRect().width]),
          noticeSize: [rect.width, rect.height], decorative: copy.getAttribute('aria-hidden') === 'true' &&
            (check.getAttribute('aria-hidden') === 'true' || !!check.closest('[aria-hidden="true"]')),
          checkAnimationCount: check.getAnimations().length, checkVisible: check.checkVisibility({ opacityProperty: true }) &&
            getComputedStyle(check).clipPath === 'none' };
      })()`);
      assert.deepEqual(glyphs, { copy: 'copy', copySize: 14,
        noticeGlyphs: [['check-notice', '0 0 16 16', 16], ['copy-notice', '0 0 16 16', 16]], noticeSize: [16, 16], decorative: true,
        checkAnimationCount: 0, checkVisible: true });
    });
    assert.deepEqual(await geometry(), before, 'showing a receipt preserves the canvas, messages and composer bounds');
    await screenshot(`PX-copy-controls-${template}.png`);
    await key('Tab', 'Tab', 9);
    await poll(() => evaluate(`document.activeElement === ${query(resource)}`));
    const placement = await evaluate(`(() => {
      const button = ${query(resource)};
      const toast = ${query(notice)}.getBoundingClientRect();
      const arrange = ${query('.workflow-arrange')};
      const footer = ${query('.comfy-canvas-footer')}?.getBoundingClientRect();
      const safeClose = ${query('.comfy-canvas-footer > button')};
      const hit = el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      };
      return { reachable: hit(button), inCanvas: !!${query(notice)}.closest('.workflow-copy-notices'),
        inFooter: !!${query(notice)}.closest('.comfy-canvas-status'), right: toast.right, left: toast.left,
        top: toast.top, bottom: toast.bottom, width: toast.width, arrangeRight: arrange?.getBoundingClientRect().right,
        arrangeReachable: arrange && hit(arrange), footerBottom: footer?.bottom,
        safeCloseLeft: safeClose?.getBoundingClientRect().left, safeCloseReachable: safeClose && hit(safeClose) };
    })()`);
    t.diagnostic(JSON.stringify(placement));
    assert(placement.reachable, 'the visible resource button receives the pointer while the copy receipt is active');
    assert(placement.width <= 320);
    if (comfy) {
      assert(placement.inFooter && placement.top >= before.frame.bottom && placement.bottom <= placement.footerBottom);
      assert(placement.safeCloseReachable && placement.safeCloseLeft - placement.right >= 8);
    } else {
      assert(placement.inCanvas);
      assert.equal(before.frame.right - placement.right, 16);
      assert.equal(before.frame.bottom - placement.bottom, 16);
      assert(placement.arrangeReachable && placement.left - placement.arrangeRight >= 8);
    }
    await screenshot(`019-copy-receipt-${template}.png`);
    await fill('#task-instruction', editedDraft);
    assert(await evaluate(`!!${query(notice)}`), 'the composer accepts input while the receipt is visible');
    assert.equal(await evaluate(editorText('#task-instruction')), editedDraft);
    if (comfy) {
      await click(`.comfy-canvas-status ${closeNotice}`);
      await poll(() => evaluate(`!${query(notice)}`));
      assert(await evaluate(`document.activeElement === ${query(firstCopy)}`));
      assert.deepEqual(await geometry(), before, 'closing a footer receipt does not resize the native frame');
      await click(firstCopy);
      await key('Tab', 'Tab', 9);
      await poll(() => evaluate(`${query(notice)} && document.activeElement === ${query(resource)}`));
    }
    await click(resource);
    await poll(() => evaluate(`${query('#tab-panels')}?.ariaSelected === 'true'`));
    await click('#tab-conversation');
    assert.equal(await evaluate(editorText('#task-instruction')), editedDraft);
    if (!comfy) {
      await evaluate(`${query(messages)}.focus({ preventScroll: true })`);
      await key('Home', 'Home', 36);
      await poll(() => evaluate(`${query(messages)}.scrollTop === 0`));
      await evaluate(`window.copiedText = ''; ${query(firstCopy)}.focus({ preventScroll: true })`);
      await key('Enter', 'Enter', 13);
      await poll(() => evaluate(`!!${query(notice)}`));
      assert.equal(await evaluate('window.copiedText'), '首行核对材料。\n\n请打开资料核对原始记录。');
      await evaluate(`${query(jumpLatest)}.focus({ preventScroll: true })`);
      await key('Enter', 'Enter', 13);
      await poll(() => evaluate(`(() => {
        const scroll = ${query(messages)};
        return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 3 && document.activeElement === scroll;
      })()`));
      assert(await evaluate(`!!${query(notice)}`), 'jumping to the latest message keeps the receipt active');
      assert.equal(await evaluate(editorText('#task-instruction')), editedDraft);
    }
    if (comfy) {
      const footerStack = '.comfy-canvas-status .message-copy-notices';
      const lastCopy = '[data-entry-id="message-47"] button[aria-label="复制消息"]';
      const lastNoticeClose = `${footerStack} [data-message-id="message-47"] ${closeNotice}`;
      await evaluate(`${query(lastCopy)}.focus()`);
      await key('Enter', 'Enter', 13);
      await poll(() => evaluate(`!!${query(lastNoticeClose)}`));
      const focusedClose = () => evaluate(`document.activeElement === ${query(lastNoticeClose)}`);
      for (let index = 0; index < 6 && !(await focusedClose()); index++) await key('Tab', 'Tab', 9);
      assert(await focusedClose(), 'Tab reaches the ComfyUI receipt after copying the latest message by keyboard');
      await key('Enter', 'Enter', 13);
      await poll(() => evaluate(`document.activeElement === ${query(lastCopy)} && !${query(lastNoticeClose)}`));

      const copyThree = () => evaluate(`for (const id of ['source', 'message-1', 'message-2']) {
        document.querySelector('[data-entry-id="' + id + '"] button[aria-label="复制消息"]').click();
      }`);
      await evaluate('window.rejectClipboardWrite = true');
      await copyThree();
      await poll(() => evaluate(`${query(footerStack)}.querySelectorAll('.message-copy-notice[data-failed]').length === 3`));
      assert(await evaluate(`${query(footerStack)}.scrollWidth > ${query(footerStack)}.clientWidth`),
        'three longer failure receipts overflow the narrow footer');
      await evaluate(`${query(`${footerStack} ${closeNotice}`)}.focus()`);
      await key('Tab', 'Tab', 9);
      assert(await evaluate(`(() => {
        const button = document.activeElement, rect = button.getBoundingClientRect();
        return button.closest('[data-message-id="message-1"]') !== null &&
          button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`), 'Tab reaches an older receipt inside the footer stack');
      assert.deepEqual(await geometry(), before, 'three receipts keep the native frame stable');
      await evaluate(`${query(footerStack)}.scrollLeft = 0`);
      const footerPoint = await evaluate(`(() => {
        const clip = ${query(footerStack)}.getBoundingClientRect();
        return { x: clip.x + clip.width / 2, y: clip.y + clip.height / 2 };
      })()`);
      await rpc('Input.dispatchMouseEvent', { type: 'mouseWheel', ...footerPoint, deltaX: -500, deltaY: 0 });
      await poll(() => evaluate(`${query(footerStack)}.scrollLeft < 0`));
      await evaluate('window.rejectClipboardWrite = false');
      await click(lastCopy);
      await poll(() => evaluate(`!!${query(lastNoticeClose)}?.closest('.message-copy-notice:not([data-failed])')`));
      assert(await evaluate(`(() => {
        const close = ${query(lastNoticeClose)}, clip = ${query(footerStack)}.getBoundingClientRect();
        const rect = close.getBoundingClientRect();
        return rect.left >= clip.left && rect.right <= clip.right &&
          close.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      })()`), 'a new copy reveals its close button even after the footer was scrolled');

      await rpc('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1.25, mobile: false });
      await poll(() => evaluate('innerWidth === 1280'));
      await evaluate('document.activeElement.blur()');
      await copyThree();
      assert(await evaluate(`(() => {
        const stack = ${query(footerStack)}, clip = stack.getBoundingClientRect();
        const cards = [...stack.querySelectorAll('.message-copy-notice')].map(card => card.getBoundingClientRect());
        return cards.length === 3 && cards.every(card => card.left >= clip.left && card.right <= clip.right && card.top >= clip.top && card.bottom <= clip.bottom);
      })()`), 'three complete cards are visible at the same time in a wide window');
      await screenshot('019-copy-stack-comfyui.png');
      await rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
      const sourceReceipt = `${footerStack} [data-message-id="source"]`;
      await evaluate(`window.sourceReceipt = ${query(sourceReceipt)}; true`);
      assert(await evaluate(`!!window.sourceReceipt && !window.sourceReceipt.querySelector('svg')?.getAnimations().length`),
        'changing the motion preference leaves the prior confirmation at rest');
      const movesOtherCards = (selector, newestId) => evaluate(`new Promise(resolve => {
        const stack = ${query(footerStack)};
        const observer = new MutationObserver(() => {
          if (stack.firstElementChild?.dataset.messageId !== ${JSON.stringify(newestId)}) return;
          observer.disconnect();
          const glyph = stack.firstElementChild.querySelector('.message-copy-notice-symbol svg');
          const paper = stack.firstElementChild.querySelector('[data-pixel-icon="copy-notice"] path:last-child');
          const alignment = paper?.getAnimations()[0]?.effect.getKeyframes()[1];
          const reordered = [...stack.children].some(row => row.getAnimations().some(animation =>
            animation.id === 'copy-notice-reorder' && animation.effect.getTiming().duration === 140 &&
            Math.abs(new DOMMatrix(animation.effect.getKeyframes()[0].transform).m41) > 8));
          resolve({ reordered, sameCard: stack.firstElementChild === window.sourceReceipt,
            confirmationDuration: glyph?.getAnimations()[0]?.effect.getTiming().duration,
            alignment: alignment && [alignment.offset * 160, alignment.transform] });
        });
        observer.observe(stack, { childList: true });
        ${query(selector)}.click();
        setTimeout(() => { observer.disconnect(); resolve(false); }, 800);
      })`);
      const waitForRest = () => poll(() => evaluate(`![...${query(footerStack)}.children].some(row =>
        row.getAnimations().some(animation => animation.id === 'copy-notice-reorder'))`));
      const repeated = await movesOtherCards(firstCopy, 'source');
      assert(repeated.reordered, 're-copying the oldest receipt animates the horizontal reorder');
      await t.test('PX-023 a new receipt replays 160 ms confirmation in the same card', () => {
        assert(repeated.sameCard);
        assert.equal(repeated.confirmationDuration, 160);
        assert.deepEqual(repeated.alignment, [60, 'translate(-2px, -2px)']);
      });
      await waitForRest();
      assert((await movesOtherCards(lastCopy, 'message-47')).reordered, 'adding another receipt shifts existing cards over 140 ms');
      await waitForRest();
      assert((await movesOtherCards(lastNoticeClose, 'source')).reordered, 'closing the newest receipt shifts existing cards over 140 ms');
      const history = 'dialog[open][aria-label="项目会话历史"]';
      const openHistory = () => click('.comfy-session-actions button', '项目会话历史');
      const closeHistory = () => click(`${history} button[aria-label="关闭弹窗"]`);
      const lastSymbol = `${footerStack} [data-message-id="message-47"] .message-copy-notice-symbol`;
      const animationCount = () => evaluate(`${query(lastSymbol)}?.getAnimations({ subtree: true }).length ?? 0`);
      const playLastConfirmation = async () => {
        await click(lastCopy);
        await poll(async () => (await animationCount()) > 0, 12);
      };
      const holdLastCopy = async () => {
        await evaluate('window.holdClipboardWrite = true');
        await click(lastCopy);
        await poll(() => evaluate('typeof window.releaseClipboardWrite === "function"'));
      };
      await rpc('Animation.enable');
      await rpc('Animation.setPlaybackRate', { playbackRate: 0.2 });
      await t.test('PX-023 a held clipboard receipt is static behind project history and stays at rest after closing it', async () => {
        await holdLastCopy();
        assert(!(await evaluate(`!!${query(lastNoticeClose)}`)), 'no receipt exists while the native write is pending');
        await openHistory();
        await poll(() => evaluate(`!!${query(history)}`));
        await evaluate('window.releaseClipboardWrite()');
        await poll(() => evaluate(`${query(lastSymbol)}?.parentElement.textContent.includes('已复制')`));
        const whileObscured = await animationCount();
        await closeHistory();
        await poll(() => evaluate(`!${query(history)}`));
        assert.deepEqual([whileObscured, await animationCount()], [0, 0]);
      });
      await t.test('PX-023 opening project history stops an in-progress confirmation and closing it does not replay it', async () => {
        await playLastConfirmation();
        await openHistory();
        await poll(() => evaluate(`!!${query(history)}`));
        const whileObscured = await animationCount();
        await closeHistory();
        await poll(() => evaluate(`!${query(history)}`));
        assert.deepEqual([whileObscured, await animationCount()], [0, 0]);
      });
      await t.test('PX-023 blur, hidden documents and reduced motion stop active confirmation without replay', async () => {
        const checkInterruption = async (interrupt, restore) => {
          await playLastConfirmation();
          try {
            await interrupt();
            await poll(async () => (await animationCount()) === 0, 5);
          } finally {
            await restore();
          }
          assert.equal(await animationCount(), 0);
        };
        await checkInterruption(
          () => evaluate("Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false }); window.dispatchEvent(new Event('blur'))"),
          () => evaluate("delete document.hasFocus; window.dispatchEvent(new Event('focus'))"),
        );
        await checkInterruption(
          () => evaluate("Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange'))"),
          () => evaluate("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))"),
        );
        const prefer = value => rpc('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
        await checkInterruption(() => prefer('reduce'), () => prefer('no-preference'));
      });
      const verifyFreshAnnouncement = async (text) => {
        await holdLastCopy();
        const announcement = await evaluate(`new Promise(resolve => {
          const close = ${query(lastNoticeClose)};
          const card = close.closest('.message-copy-notice');
          const text = () => [...card.children].filter(child => child.tagName === 'SPAN' && !child.hasAttribute('aria-hidden'));
          close.focus();
          const originalText = text()[0];
          const finish = () => {
            observer.disconnect();
            const children = text();
            resolve({ cardStable: card.isConnected && ${query(lastNoticeClose)} === close,
              focusKept: document.activeElement === close, replaced: children[0] !== originalText,
              text: children.map(child => child.textContent), live: card.closest('[aria-live]')?.ariaLive });
          };
          const observer = new MutationObserver(finish);
          observer.observe(card, { subtree: true, childList: true });
          window.releaseClipboardWrite();
          setTimeout(finish, 350);
        })`);
        assert.deepEqual(announcement, { cardStable: true, focusKept: true, replaced: true, text: [text], live: 'polite' });
      };
      await t.test('PX-023 identical success renews the live text and keeps the close button focused', async () => {
        await verifyFreshAnnouncement('已复制');
      });
      await evaluate('window.rejectClipboardWrite = true');
      await click(lastCopy);
      await poll(() => evaluate(`!!${query(lastNoticeClose)}?.closest('.message-copy-notice[data-failed]')`));
      await t.test('PX-023 clipboard failure shows a static alert and its existing message', async () => {
        const failed = await evaluate(`(() => {
          const card = ${query(lastNoticeClose)}.closest('.message-copy-notice');
          const glyph = card.querySelector('svg');
          return { icon: glyph.dataset.pixelIcon, animations: glyph.getAnimations().length,
            text: card.textContent, size: [glyph.getAttribute('viewBox'), glyph.getBoundingClientRect().width] };
        })()`);
        assert.deepEqual(failed, { icon: 'alert-notice', animations: 0, text: '复制失败，请重试', size: ['0 0 16 16', 16] });
      });
      await t.test('PX-023 identical failure renews the live text and keeps the close button focused', async () => {
        await verifyFreshAnnouncement('复制失败，请重试');
      });
      await t.test('PX-022 Enter visibly presses the front copy sheet for 100 ms', async () => {
        await evaluate(`${query(lastCopy)}.focus()`);
        await key('Enter', 'Enter', 13);
        const press = await evaluate(`(() => {
          const page = ${query(lastCopy)}.querySelector('svg path:last-child');
          const active = page?.getAnimations()[0];
          return { duration: active?.effect.getTiming().duration, x: new DOMMatrix(getComputedStyle(page).transform).m41 };
        })()`);
        assert.deepEqual(press, { duration: 100, x: -1 });
      });
      await rpc('Animation.setPlaybackRate', { playbackRate: 1 });
      await click('.comfy-canvas-footer > button', '安全关闭画布');
      await poll(() => evaluate(`${query('.comfy-native-frame h3')}?.textContent === '画布已关闭'`));
    }
  });
}
