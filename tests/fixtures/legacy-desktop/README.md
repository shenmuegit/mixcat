# Legacy desktop migration oracles

These are the desktop helpers and business Worker from the `c0e2918` migration
baseline. Their imports point at the current shared contracts and TypeScript
reference engine; they are used only by regression tests and Rust parity
oracles. The Rust desktop and engine are the production hosts.

`panels.ts` keeps the original `PanelHost` behavior for the native panel oracle.
That oracle supplies a controlled native view/session boundary. It does not
load an Electron installation. The fixture is excluded from TypeScript's
application check because Electron types are no longer a project dependency.
