import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { parseItemReference, parseWorkContext } from '../src/shared/project-items.js';
import { validateRpcRequest } from '../src/shared/comfy-bridge.js';
import * as sharedTypes from '../src/shared/types.js';

const RETIRED_WORKFLOW_COMMANDS = [
  'configure_template',
  'create_demo',
  'delete_edge',
  'delete_group',
  'delete_node',
  'move_node',
  'move_nodes',
  'pause',
  'pause_node',
  'reset_workflow',
  'resume',
  'resume_node',
  'save_edge',
  'save_edge_layout',
  'save_group',
  'save_node',
  'save_review_policy',
  'steer_node_message',
  'stop',
  'template_setup',
];

test('the native workbench forwards exactly the declared AppCommand names and fields', () => {
  const program = ts.createProgram(['src/shared/types.ts'], {
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
  });
  const checker = program.getTypeChecker();
  const source = program.getSourceFile('src/shared/types.ts')!;
  const definition = source.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === 'AppCommand');
  assert(definition);
  const commands = checker.getTypeAtLocation(definition);
  assert(commands.isUnion());
  const expected: Record<string, string[]> = {};
  for (const command of commands.types) {
    const kind = checker.getTypeOfSymbolAtLocation(command.getProperty('type')!, source);
    for (const literal of kind.isUnion() ? kind.types : [kind]) {
      assert(literal.isStringLiteral());
      const fields = command.getProperties().map(property => property.name);
      expected[literal.value] = [...new Set([...(expected[literal.value] ?? []), ...fields])].sort();
    }
    for (const nonNullableField of ['sessionId', 'issueId', 'work_context']) {
      const symbol = command.getProperty(nonNullableField);
      if (!symbol) continue;
      const fieldType = checker.getTypeOfSymbolAtLocation(symbol, source);
      const parts = fieldType.isUnion() ? fieldType.types : [fieldType];
      assert.equal(
        parts.some(part => (part.flags & ts.TypeFlags.Null) !== 0),
        false,
        `${nonNullableField} must not accept null`,
      );
    }
    const executableSymbol = command.getProperty('executable');
    if (executableSymbol) {
      const fieldType = checker.getTypeOfSymbolAtLocation(executableSymbol, source);
      const parts = fieldType.isUnion() ? fieldType.types : [fieldType];
      assert.equal(parts.some(part => (part.flags & ts.TypeFlags.Null) !== 0), true);
    }
  }
  const native = JSON.parse(readFileSync('native/desktop/command-fields.json', 'utf8'));
  assert.deepEqual(native, expected);
  for (const retired of RETIRED_WORKFLOW_COMMANDS) {
    assert.equal(Object.hasOwn(expected, retired), false, `${retired} must be retired`);
  }
  assert.deepEqual(expected.create_project, ['name', 'root', 'template', 'type']);
});

test('SESSION_TOOLS and parseWorkContext match single-session and unified issue/document contracts', () => {
  assert.deepEqual(sharedTypes.SESSION_TOOLS, [
    'get_project_context',
    'read_history',
    'request_review',
    'get_review',
    'search_project_items',
    'get_project_item',
    'update_project_item',
  ]);
  assert.equal('WORKFLOW_TOOLS' in sharedTypes, false);

  assert.deepEqual(
    parseWorkContext({
      primaryIssueId: 'issue-1',
      references: [
        { projectId: 'proj-1', kind: 'issue', id: 'issue-1' },
        { projectId: 'proj-1', kind: 'document', id: 'doc-1' },
      ],
    }),
    {
      primaryIssueId: 'issue-1',
      references: [
        { projectId: 'proj-1', kind: 'issue', id: 'issue-1' },
        { projectId: 'proj-1', kind: 'document', id: 'doc-1' },
      ],
    },
  );
  assert.deepEqual(parseWorkContext({ references: [] }), {
    primaryIssueId: null,
    references: [],
  });

  assert.throws(() => parseWorkContext({ primary_issue_id: 'issue-1', references: [] }), /工作关联格式不正确/);
  assert.throws(() => parseWorkContext({ primary_todo_id: 'todo-1', references: [] }), /工作关联格式不正确/);
  assert.throws(
    () => parseWorkContext({ references: [{ projectId: 'proj-1', kind: 'todo', id: 'todo-1' }] }),
    /工作引用格式不正确/,
  );

  assert.deepEqual(parseItemReference('mixcat://proj-1/issue/issue-1'), {
    projectId: 'proj-1',
    kind: 'issue',
    id: 'issue-1',
  });
  assert.deepEqual(parseItemReference('mixcat://proj-1/document/doc-1'), {
    projectId: 'proj-1',
    kind: 'document',
    id: 'doc-1',
  });
  assert.equal(parseItemReference('mixcat://proj-1/todo/todo-1'), null);

  const baseRpc = {
    type: 'comfy_request',
    id: 'req-1',
    generation: 'gen-1',
    projectId: 'proj-1',
    expiresAt: Date.now() + 30000,
    request: { type: 'read_graph' },
  };
  assert.doesNotThrow(() =>
    validateRpcRequest({
      ...baseRpc,
      actor: { kind: 'codex', sessionId: 'comfy-assistant', nativeThreadId: 'thread-1', turnId: 'turn-1', callId: 'call-1' },
    }),
  );
  assert.throws(
    () =>
      validateRpcRequest({
        ...baseRpc,
        actor: { kind: 'codex', nodeId: 'comfy-assistant', threadId: 'thread-1', turnId: 'turn-1', callId: 'call-1' },
      }),
    /Comfy 标识格式不正确/,
  );
});
