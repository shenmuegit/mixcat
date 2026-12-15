import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { classifyNativeRequest, nativeApprovalDecisions } from '../src/shared/native-requests.js';
import { NativeRequestCard } from '../src/renderer/NativeRequests.js';

const request = (method: string, params: any = {}) => ({ id: 'request', method, params });
test('pure native classification separates user decisions, actual host time and unsupported execution', () => {
  assert.equal(classifyNativeRequest(request('item/tool/call')), 'unsupported');
  assert.equal(classifyNativeRequest(request('currentTime/read')), 'host-time');
  assert.equal(classifyNativeRequest(request('mcpServer/elicitation/request', { mode: 'url' })), 'elicitation-url');
  assert.equal(classifyNativeRequest(request('mcpServer/elicitation/request', { mode: 'openai/form' })), 'elicitation-form');
  assert.equal(classifyNativeRequest(request('mcpServer/elicitation/request', { mode: 'openai/userVerification' })), 'unsupported');
});
test('unsupported host request UI never asks users to fabricate host JSON', () => {
  const html = renderToStaticMarkup(createElement(NativeRequestCard, { request: { ...request('item/tool/call'), key: 'k' }, onRespond: async () => {}, onError() {} }));
  assert.match(html, /尚未接入/); assert.doesNotMatch(html, /textarea|提交响应/);
});
