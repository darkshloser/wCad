# @wcad/tiling — tile scheme

The tile pyramid in the project's own CRS, shared by the browser, the API and the tile service.

| File | What is in it |
|---|---|
| `scheme.ts` | Tile scheme, resolutions, tile boxes, keys, `TILE_RENDER_VERSION`. |
| `cells.ts` | Cell zoom and LOD for the editable copy. |
| `lod.ts`, `ranking.ts`, `quantize.ts` | LOD choice, per-tile caps, MVT quantization. |
| `invalidation.ts`, `prepare.ts` | Dirty tiles after a change; tiles prepared ahead of time. |
| `compress.ts` | gzip helpers (`gzipChunks` for data held in pieces) — **Node only**, imported as `@wcad/tiling/compress`, never from the index. |
