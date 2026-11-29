# @wcad/geo-core — shared geometry

Pure TypeScript, used by the browser, the API and (as reference data) the Python workers. Depends
on no other wCAD package (dependency rule).

| Folder / file | What is in it |
|---|---|
| `types.ts`, `bbox.ts` | Basic types (`BBox`, CRS parameters); box helpers. |
| `crs/` | CRS registry, presets, local site systems. |
| `arc/` | True arcs, DXF bulge, tessellation, intersections (snap modes). |
| `simplify/` | Douglas–Peucker for the LOD pyramid. |
| `precision/` | Float32-safe rebasing for the GPU. |
| `commands/` | Undo/redo stack. |
| `input/` | Typed coordinate entry. |
| `layers/` | Backdrop / working-set split. |

Tests: `test/` (coverage gate 95 % lines).
