import { readFileSync } from 'node:fs';
import { inspectTemplateSetup, setupDecisionReady } from '../../../src/core/template-setup.js';
import { selectWorkflowCapabilities } from '../../../src/core/workflow-capabilities.js';

// The caller supplies controlled catalogs and an empty project/host. This oracle
// executes the existing business rules without opening an account or installing.
const input = JSON.parse(readFileSync(0, 'utf8'));
process.env.MIXCAT_HOST_CODEX_HOME = input.host;
const state = input.state;
const report = inspectTemplateSetup(state.project.id, state.project.template, input.root, state.nodes, input.catalog, state.templateSetup, input.retry === true);
let allowed: boolean | undefined, error: string | undefined;
try { allowed = setupDecisionReady(report, input.decision); }
catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
const selected = selectWorkflowCapabilities(state.nodes, input.catalog, input.root, input.overwritten ?? []);
process.stdout.write(JSON.stringify({ report, allowed, error, selected }));
