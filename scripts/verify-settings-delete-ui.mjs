import { run, root } from './native-build.mjs';

// Exercise the actual React settings and project dialogs with controlled data.
await run(process.execPath, ['scripts/verify-rust-desktop.mjs', 'frontend'], root, process.env);
