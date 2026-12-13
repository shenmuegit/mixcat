import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Settings } from '../src/renderer/App.js';

test('the existing settings page exposes engine login startup and waits for the system state', () => {
  const html = renderToStaticMarkup(createElement(Settings, { account: null, execute: async () => null, busy: false }));
  assert.match(html, /<button[^>]*>启动<\/button>/);
  assert.match(html, /<input[^>]*role="switch"[^>]*disabled=""/);
  assert.match(html, /登录时启动引擎/);
  assert.match(html, /读取系统设置/);
});
