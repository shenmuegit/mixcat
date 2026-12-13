import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

test('the native workbench forwards exactly the declared AppCommand names and fields', () => {
  const program = ts.createProgram(['src/shared/types.ts'], {
    noEmit: true, target: ts.ScriptTarget.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext,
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
  }
  const native = JSON.parse(readFileSync('native/desktop/command-fields.json', 'utf8'));
  assert.deepEqual(native, expected);
});
