# Block management — specification

Status: **agreed with the product owner 2026-11-28; phase 1 implemented** (§7). Phases 2–4 not started.

Code: migration 011, `apps/api/src/routes/blocks.ts`, `apps/workers/wcad_workers/blocks.py`,
`wcad_workers/entities/blocks.py`, `apps/web/src/map/rules/blockDraw.ts`,
`apps/web/src/map/engine/workingCopy.ts`, `apps/web/src/shell/BlocksPanel.tsx`. Tests:
`apps/workers/tests/test_block*.py`, `apps/web/test/map/rules/blockDraw.test.ts`,
`apps/api/test`, `apps/web/e2e/blocks.spec.ts`.

A block **definition** is a reusable drawing (e.g. `MANHOLE`) stored once per project. A block
**reference** (DXF `INSERT`) places a definition at a point with its own rotation, scale and
attribute values. The two are always kept apart: deleting a reference never deletes its definition,
and a definition that is still used is never removed silently.

## 1. Decisions

| Question | Decision |
|---|---|
| Where block data is stored | **Dedicated columns** — the complete, exact definition with the definition; placement and attribute values with each reference. **Nothing block-related goes into the attribute JSON**: it stays for the user's own information. |
| wCAD's own extended data ("WCAD" XDATA) | It is the user's custom information and **keeps going into the attribute JSON**, as today. |
| Who sees ATTRIB values | **Only the project's Owners.** Block shapes, placement and names are visible to everyone who sees the drawing. |
| ATTRIB values on the map | **Not drawn.** They are shown in their own section of Properties for the selected block reference. |
| Blocks inside blocks | **Not supported**, and never dropped silently: the check before import and the import report say how many definitions contain blocks inside blocks. |
| `MINSERT` (one reference for a grid of copies) | **Expanded** into all its copies at import; each copy gets the same attribute values. Counted in the report. |
| Blocks in the grey tiles | **One marker per reference — a small hollow diamond** at the insertion point, instead of the full block shape. The full shape is drawn by the editable copy. |
| Z | The reference's Z position (already kept) and its **Z scale**, and the **heights of the objects inside the definition**, are stored. The map draws in 2D. |
| Colours, line types, layer `0`, `BYBLOCK`/`BYLAYER` | **Stored now** (definition objects and references), drawn later with styling (Phase 4). |
| Scope | Per-project definitions. A shared library across projects, dynamic blocks and external references (XREF) are out of scope. |

## 2. Data model

### 2.1 Block definition (`block_definitions`)
- Existing: `name` (unique per project), `geometry` (simplified outline, used for fast drawing),
  `bbox`, `base_point`, `entity_count`.
- **New column `definition`** — the exact, complete definition:
  - `basePoint` (X, Y, Z);
  - `entities`: one entry per object inside the block, in file order, each with
    - `kind` (point, line, polyline, polygon, arc, circle, ellipse, text);
    - exact coordinates with Z;
    - curve definition (centre, radius, angles; ellipse axes) where there is one;
    - for texts: content, height, rotation, width factor, alignment (as in the text spec);
    - `layer` (as in the file, including `0`), `color` (index, true colour, `BYBLOCK` or
      `BYLAYER`), `linetype` (name, `BYBLOCK` or `BYLAYER`), `lineweight`;
  - `attributeDefinitions` (`ATTDEF`): tag, text position, height, rotation, invisible/constant
    flags — visible to everyone who sees the drawing.
- **New column `attribute_defaults`** — each `ATTDEF`'s prompt and default value, by tag. **Readable
  only by Owners** (§5): they may contain data.
- Coordinates in `definition` are the file's own block coordinates (not transformed): a definition is
  placed by its references.

### 2.2 Block reference (`elements`, kind `insert`)
- Existing: `geom` (insertion point), `z_values` (its Z), `block_id`, `transform` (2D affine used for
  drawing), `bbox` (the placed block's box).
- **New column `block_ref`** — the reference's own placement and display data, visible to everyone
  who sees the drawing: rotation, X/Y/Z scale, colour, line type, lineweight, and for an expanded
  `MINSERT` copy its row and column.
- **New column `block_attributes`** — the reference's `ATTRIB` values: per attribute the tag, value,
  text position, height, rotation and invisible flag. **Readable only by Owners** (§5).
- The attribute JSON (`metadata`) holds no block data.

### 2.3 Existing projects (migration)
- `block`, `xscale`, `yscale` and `rotation` move from the attribute JSON into `block_ref`; anything
  else in the JSON stays.
- Existing definitions get a `definition` built from their stored outline, **marked incomplete**:
  the outline has no curves, texts, colours or heights, and the original file is not kept. Nothing
  breaks; the Blocks panel shows "incomplete — import the drawing again for full detail", and
  re-importing gives the exact version.

## 3. Import (DXF)

- **Definitions:** every object inside a block is read exactly into `definition` — curves as curves,
  texts as texts, with layer, colour, line type and Z. The simplified outline is still built for
  drawing.
- **References:** placement into `block_ref`; `ATTRIB` values into `block_attributes`; the file's
  WCAD extended data into the attribute JSON.
- **`ATTDEF`** with the definition.
- **Blocks inside blocks:** the inner references are left out. The check before import shows
  "N block definitions contain blocks inside blocks, which are not supported; the inner blocks will
  not be imported", and the report repeats the counts.
- **`MINSERT`:** expanded into rows × columns references, each with the same attribute values.
- **Transformation into the project's CRS:** the insertion point is transformed; rotation follows
  the grid convergence and the scale the local scale factor (as today). Definitions stay in their own
  coordinates.
- Anonymous blocks (names starting with `*`) are imported like others; what they are used for
  (hatches, dimensions) is reported when those entity types are not supported.

## 4. Drawing

- **Tiles:** one small hollow diamond per block reference at its insertion point, never the block's
  shape. Markers follow the same thinning rules as points.
- **Editable copy:** each reference in a cell carries its definition's id and its placement; the
  browser fetches each exact definition once (`POST /api/projects/:id/block-definitions`) and draws
  every reference by applying its placement (base point, scale, rotation, insertion point — in that
  order). Until a definition has arrived, and for a definition that no longer exists, the reference
  shows as a point. Texts inside blocks are drawn with the text rules. Geometry is never copied
  per reference on the server.
- With blocks drawn by the editable copy, the exception "keep tiles where there are block
  references" (performance spec T) is removed.
- Selecting: clicking anywhere on a drawn block selects the reference.

## 5. Rights

| Data | Owner | Editor | Viewer | Geometry viewer |
|---|---|---|---|---|
| Block definitions (names, shapes, attribute tags) | ✓ | ✓ | ✓ | ✓ |
| Attribute prompts and default values (`ATTDEF`) | ✓ | — | — | — |
| Reference placement (point, rotation, scale) | ✓ | ✓ | ✓ | ✓ |
| ATTRIB values — see, edit, search | ✓ | — | — | — |

- `block_attributes` and `attribute_defaults` are not selectable by the application role; they are
  read and written through database functions that check the Owner role. Cells and tiles never
  carry them.

## 6. User interface

- **Blocks button** in the toolbar opens the **Blocks** side panel:
  - the project's definitions: name, number of references, used/unused, "incomplete" for
    definitions from before this change;
  - search by name.
- **Properties** of a selected block reference:
  - Block: name, insertion point (X, Y, Z), rotation, X/Y/Z scale;
  - **Block attributes** (Owners only): a table of tag and value, separate from the attribute JSON;
  - the attribute JSON editor, as for every object.
- Later phases add the actions to the panel and to the reference's right-click menu, each clearly
  marked whether it affects **one reference** or **the definition and all its references**.

## 7. Phases

1. **Correct data and drawing:** migration (§2), import (§3), tile markers and editable-copy drawing
   (§4), rights (§5), Blocks panel and Properties (§6).
2. **References:** find references of a definition, select similar, counts, editing ATTRIB values
   and searching by them (Owners only). Moving, rotating and scaling come with the editing tools.
3. **Definitions:** create from a selection, rename, duplicate, delete and purge with reference
   checks and confirmation, replace a reference's definition, edit a definition in a restricted mode
   with "affects N references".
4. **Later:** drawing colours, line types and `BYBLOCK`/`BYLAYER`; explode; single-block import and
   export (with DXF export); a shared library.

## 8. Tests

- Import: exact definitions (curves, texts, colours, Z), ATTDEF/ATTRIB, blocks inside blocks
  reported, `MINSERT` expanded, transformation, the attribute JSON left without block data.
- Rights: ATTRIB values readable by Owners only (database test as each role).
- Migration: placement moved out of the JSON.
- Drawing: placement order (base point, scale, rotation, point) against known values, shared between
  the browser and the importer.
- Browser: Blocks panel counts; Properties shows ATTRIB values to an Owner only.
- Measurement with `attributes-1m.dxf` (350,000 references): tile size and build time before/after
  the markers; editable-copy drawing time.

## 9. Settled on 2026-11-28

- ATTRIB values: seen, edited and searched by Owners only; not drawn; shown in Properties.
- Attribute tags visible to all; prompts and default values to Owners only.
- wCAD's own extended data stays in the attribute JSON.
- `MINSERT` expanded; blocks inside blocks not supported but reported; tile marker: small hollow
  diamond.
- Definitions imported before this change: kept, marked incomplete; re-import gives full detail.
