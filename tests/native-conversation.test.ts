import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConversationFeed } from '../src/renderer/Conversation.js';
import type { ConversationEntry } from '../src/shared/types.js';

test('shared conversation renders native thoughts and Markdown without host audit cards or empty replies', () => {
  const native = (id: string, direction: ConversationEntry['direction'], item: any, text: string): ConversationEntry => ({ id, seq: 1, sessionId: 'plan', taskId: null, nativeThreadId: 'thread', turnId: 'turn', itemId: id, direction, source: { kind: 'session', sessionId: 'plan', name: 'plan' }, content: item, rawItem: item, text, createdAt: '', status: 'completed' });
  const entries = [
    native('audit', 'event', { type: 'executionProvenance' }, '执行来源：host audit'),
    native('permissions', 'event', { type: 'sessionConfiguration' }, '原生会话权限：workspaceWrite'),
    native('thought', 'output', { type: 'reasoning', summary: ['**Inspect sources**'], content: [] }, ''),
    native('answer', 'output', { type: 'agentMessage', text: '## Result\n\n**Ready**\n\n- One\n- Two', phase: 'final_answer' }, '## Result\n\n**Ready**\n\n- One\n- Two'),
    native('empty', 'output', { type: 'agentMessage', text: '' }, ''),
    native('shell', 'event', { type: 'commandExecution', command: 'echo hello', aggregatedOutput: 'hello\n', status: 'completed' }, 'echo hello\nhello\n'),
  ];
  const before = structuredClone(entries);
  for (const projectTimeline of [false, true]) {
    const html = renderToStaticMarkup(createElement(ConversationFeed, { entries, nodes: [], projectTimeline, onOpen() {} } as any));
    assert.doesNotMatch(html, /执行来源|原生会话权限|>执行记录<|原生会话记录|data-entry-id="empty"/);
    assert.match(html, /<summary aria-label="执行记录 · echo hello · 已完成">/);
    assert.match(html, /<details class="native-reasoning"/);
    assert.match(html, /<strong>Inspect sources<\/strong>/);
    assert.match(html, /<h2>Result<\/h2>/); assert.match(html, /<strong>Ready<\/strong>/); assert.match(html, /<li>One<\/li>/);
    assert.match(html, /data-native-phase="final_answer"/);
    assert.match(html, projectTimeline ? /<details class="native-tool workspace-disclosure"/ : /<details class="native-tool"/);
    assert.match(html, /hello/); assert.match(html, /completed/);
  }
  assert.deepEqual(entries, before);
});
