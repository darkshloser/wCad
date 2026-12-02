# Text — specification

Status: **agreed with the product owner 2026-11-28; implemented** (at most 100 characters per text).

Code: `packages/store-contract/src/text.ts`, `apps/web/src/map/rules/textRules.ts`,
`apps/web/src/map/engine/texts.ts`, `apps/web/src/components/TextPlacer.tsx`,
`apps/workers/wcad_workers/text.py`, `wcad_workers/entities/text.py`, migration 010. Tests:
`packages/store-contract/test/text.test.ts`, `apps/workers/tests/test_text.py`, `apps/web/e2e/text.spec.ts`.

First step of text support: imported texts shown correctly, a Text tool for new single-line texts,
and editing in Properties. Moving and rotating texts with the mouse come with the editing tools
(Phase 4).

## 1. Decisions

| Question | Decision |
|---|---|
| Texts in the grey tiles | **Never.** Texts are drawn only in the editable copy. Since 2026-12-01 the browser draws no tiles and has no object limit (performance spec Z1–Z2), so texts show at every zoom (hidden below 4 px). |
| Size | **In drawing units**, like CAD: a 2.5 m high text is 2.5 m on the map. Hidden when smaller than 4 screen pixels. |
| Length | **1 to 100 characters** for a saved text (new or edited). Imported texts keep their full content. |
| MTEXT | Words and line breaks kept; formatting codes dropped. The import report counts texts that lost formatting. |
| Font | One built-in sans-serif font. DXF text styles are ignored in this step. |
| Texts inside blocks | Not in this step (counted in the import report as before). |

## 2. What a text is

- A point — the **anchor** — plus:
  - `content` (the text; line breaks allowed in imported MTEXT);
  - `height` (drawing units, > 0);
  - `rotation` (degrees, counter-clockwise);
  - `halign`: `left` | `center` | `right`;
  - `valign`: `baseline` | `bottom` | `middle` | `top`;
  - `widthFactor` (default 1).
- The content is drawing content, not an attribute: it is visible to every role that sees the
  drawing (including Geometry viewers), and is stored in its own column, not in the attributes.
- Its footprint (used for selection, rectangle selection and loading) is an approximate box:
  - width = 0.6 × height × width factor × the longest line's characters;
  - height = number of lines × 1.4 × height;
  - placed by the alignment and rotated about the anchor.

## 3. Import (DXF)

- `TEXT`: content, height, rotation, width factor, alignment. For any alignment other than
  left/baseline, the anchor is the DXF alignment point.
- `MTEXT`: plain text with line breaks, character height, rotation (or text direction), attachment
  point mapped to the alignments above.
- Transformation into the project's CRS: the anchor is transformed, the rotation is corrected by the
  local grid convergence and the height scaled by the local scale factor (as for arcs).

## 4. Drawing and selecting

- A separate canvas layer above the editable objects (also when WebGL draws the rest).
- Font size in pixels = height ÷ resolution; rotation, alignment and width factor applied.
- Click on the text's box selects it; the selected text shows its box in the selection colour.
  Snapping uses the anchor.

## 5. Text tool and editing

- **Text** in the toolbar, or the `TEXT` command:
  1. Click the anchor (snapping applies).
  2. Type into a small box at that point.
  3. Optionally change height and rotation (height defaults to 2.5, then to the last height used).
  4. Enter saves; Esc cancels.
- **Properties** of a selected text: a Text section with content, height, rotation and alignment,
  saved with the usual version check.
- Delete as any object.

## 6. Technical notes

- Migration 010: `elements.text`; existing imported texts are moved over (content and height out of
  the attributes, into `text` and `params`).
- The binary element format carries the text; cell addresses carry a format version, so cached
  cells without text are not reused.
- The tile query leaves texts out explicitly.
- Texts inside blocks are drawn with these rules (block-management spec §4).
- Not in this step: text styles and fonts, mouse move/rotate, text search, DXF export.
