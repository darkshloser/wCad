# @wcad/web — browser client

React + OpenLayers. Runs under Vite (`:5173`), reaching the API and tiles same-origin through
the Vite proxy (knowledge/system-architecture.md).

| Folder | What is in it |
|---|---|
| `src/map/engine.ts` | `CadEngine`, the facade the shell calls: owns the OpenLayers map and layers, tools and Draw, selection, keyboard and pointer input, saving; wires the parts below. |
| `src/map/engine/` | The engine's parts: `workingCopy.ts` (records, features, block definitions), `viewLoader.ts` (what loads when; cells), `snapper.ts` (snapping), `clickTools.ts` (Line and Arc tools), `changePoller.ts` (colleagues' edits), `texts.ts` (text style), `styles.ts`, `features.ts` (record → feature), `webgl.ts` (WebGL fallback check). |
| `src/map/rules/` | DOM-free rules, each unit-tested: selection, toolRules, snapping, lineChain, sketchGeometry, textRules, blockDraw, cellPlan, loadRules, workingSetPlan, viewFit, instrumentation. May not import the engine or UI (dependency rule). |
| `src/map/` (other) | OpenLayers-bound helpers: `backdrop.ts` (grey tiles), `tileGrid.ts`, `hitTest.ts`, `sketchStyle.ts`. |
| `src/data/` | Talking to the server: `api.ts` (client), `RemoteStore.ts` (GeometryStore over HTTP), `cellStore.ts` (IndexedDB cells), `elementFetch.ts` + `elementWorker.ts` (binary decode in a worker), `upload.ts` + `uploadPlan.ts`. |
| `src/auth/` | OIDC sign-in (`oidc.ts`). |
| `src/settings/` | Per-browser settings: snapping, view, the last view per project (`viewMemory.ts`), WebGL support (`graphicsEnv.ts`). |
| `src/import/` | Import rules without UI: CSV parsing (`csv.ts`, same cases as the worker), `importRules.ts`. |
| `src/shell/` | App frame and panels: AuthGate, TopBar, MembersPanel, BlocksPanel; `shell/import/` the Import dialog, Imports panel and CSV wizard (`import/csv/` its steps). |
| `src/components/` | Toolbar, StatusBar, CommandLine, SnapMenu, ViewMenu, PropertiesPanel, TextPlacer. |
| `src/landing/` | Landing and Register pages. |
| `App.tsx`, `Root.tsx`, `routes.ts`, `main.tsx` | Entry and page routing. |

## Tests

- Unit: `test/` mirrors `src/` (`test/map/rules/snapping.test.ts` tests `src/map/rules/snapping.ts`).
  Run with `.\wcad.ps1 test`.
- Browser: `e2e/*.spec.ts` (Playwright) against the running stack: `.\wcad.ps1 e2e`.
- Typecheck: `pnpm --filter @wcad/web typecheck` (the root typecheck does not cover the web app).
