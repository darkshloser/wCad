// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

/**
 * Fixture generator (IMPLEMENTATION-PLAN.md section 2).
 *
 * Fixtures are infrastructure, not an afterthought: without realistic large test data, the
 * tests that actually matter at scale never get written.
 *
 * Geometry is clustered rather than uniformly random. Uniform random geometry is unrealistically
 * easy on spatial indexes and produces falsely optimistic benchmarks.
 *
 *   node --experimental-strip-types tools/fixtures/generate.ts
 *   node --experimental-strip-types tools/fixtures/generate.ts --entities 10000000 --out large.dxf
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DxfWriter, type Entity } from './dxfWriter.ts';
import {
  LOD_TOLERANCES,
  type Coord2,
  defaultRegistry,
  simplify,
} from '../../packages/geo-core/src/index.ts';

const OUT_DIR = join(process.cwd(), 'fixtures');

/** Deterministic PRNG so fixtures are reproducible across machines and CI runs. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LAYERS = ['PARCELS', 'BUILDINGS', 'UTILITIES', 'CONTOURS', 'ANNOTATION'];
const ORIGIN = { x: 500_000, y: 4_650_000 };

function clusteredPoint(rnd: () => number, spread: number): [number, number] {
  // Cluster centres are themselves spread out, giving the uneven density real drawings have.
  const cluster = Math.floor(rnd() * 40);
  const cx = ORIGIN.x + ((cluster % 8) - 4) * spread;
  const cy = ORIGIN.y + (Math.floor(cluster / 8) - 2.5) * spread;
  return [cx + (rnd() - 0.5) * spread * 0.4, cy + (rnd() - 0.5) * spread * 0.4];
}

function makeEntity(rnd: () => number, spread: number): Entity {
  const layer = LAYERS[Math.floor(rnd() * LAYERS.length)]!;
  const [x, y] = clusteredPoint(rnd, spread);
  const roll = rnd();

  if (roll < 0.3) return { type: 'POINT', layer, x, y, z: rnd() * 500 };
  if (roll < 0.55) return { type: 'LINE', layer, x1: x, y1: y, x2: x + rnd() * 60 - 30, y2: y + rnd() * 60 - 30 };
  if (roll < 0.65) return { type: 'CIRCLE', layer, cx: x, cy: y, r: 1 + rnd() * 20 };
  if (roll < 0.75) {
    const start = rnd() * 360;
    return { type: 'ARC', layer, cx: x, cy: y, r: 1 + rnd() * 25, startDeg: start, endDeg: (start + 30 + rnd() * 200) % 360 };
  }
  if (roll < 0.95) {
    const n = 3 + Math.floor(rnd() * 12);
    const points: Array<[number, number]> = [];
    let px = x;
    let py = y;
    for (let i = 0; i < n; i++) {
      px += rnd() * 20 - 10;
      py += rnd() * 20 - 10;
      points.push([px, py]);
    }
    // Roughly one polyline in five carries a bulge, exercising the arc-in-polyline path.
    const bulges = rnd() < 0.2 ? points.map((_, i) => (i === 1 ? 0.4 : 0)) : undefined;
    return { type: 'LWPOLYLINE', layer, points, closed: rnd() < 0.4, ...(bulges ? { bulges } : {}) };
  }
  return { type: 'TEXT', layer: 'ANNOTATION', x, y, height: 2.5, value: `ID-${Math.floor(rnd() * 1e6)}` };
}

// ---------------------------------------------------------------------------------- attributes

const pick = <T>(rnd: () => number, list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;
const pad = (n: number, width: number) => String(n).padStart(width, '0');
const isoDate = (rnd: () => number, from: number, to: number) =>
  new Date(Date.UTC(from, 0, 1) + rnd() * (Date.UTC(to, 0, 1) - Date.UTC(from, 0, 1))).toISOString().slice(0, 10);
const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

const FEATURE_CLASSES = ['parcel', 'building', 'road', 'water_pipe', 'sewer', 'power_cable', 'telecom', 'gas_pipe', 'contour', 'survey_point'];
const MUNICIPALITIES = ['Sofia', 'Plovdiv', 'Varna', 'Burgas', 'Ruse', 'Stara Zagora', 'Pleven', 'Sliven', 'Dobrich', 'Shumen'];
const STREETS = ['Vitosha', 'Rakovski', 'Tsar Simeon', 'Graf Ignatiev', 'Shipka', 'Oborishte', 'Hristo Botev', 'Vasil Levski', 'Aleksandrovska', 'Knyaz Boris I'];
const MATERIALS = ['concrete', 'steel', 'PE-HD', 'PVC', 'cast iron', 'copper', 'asphalt', 'brick', 'stone', 'timber'];
const LAND_USE = ['residential', 'commercial', 'industrial', 'agricultural', 'forest', 'transport', 'public', 'mixed'];
const METHODS = ['GNSS RTK', 'total station', 'laser scan', 'photogrammetry', 'digitised map'];

/**
 * Forty realistic-looking attribute fields per object (cadastre, utilities, survey metadata).
 * Synthetic throughout: owner names, emails (example.com) and phone numbers are invented, so the
 * fixture never contains personal data while still exercising the GDPR search and erase tools.
 */
export function makeAttributes(rnd: () => number, index: number, layer: string, fields = 40): Record<string, unknown> {
  const ownerNo = Math.floor(rnd() * 90_000) + 10_000;
  const all: Record<string, unknown> = {
    object_id: `OBJ-${pad(index + 1, 8)}`,
    layer_code: layer,
    feature_class: pick(rnd, FEATURE_CLASSES),
    status: pick(rnd, ['existing', 'planned', 'under construction', 'demolished']),
    owner_type: pick(rnd, ['state', 'municipal', 'private', 'company']),
    owner_name: `Owner ${ownerNo}`,
    parcel_id: `${pad(Math.floor(rnd() * 99_999), 5)}.${pad(Math.floor(rnd() * 9_999), 4)}.${pad(Math.floor(rnd() * 999), 3)}`,
    cadastral_district: `CD-${pad(Math.floor(rnd() * 500), 3)}`,
    municipality: pick(rnd, MUNICIPALITIES),
    settlement: `Settlement ${Math.floor(rnd() * 300) + 1}`,
    street: pick(rnd, STREETS),
    street_number: String(Math.floor(rnd() * 250) + 1),
    postal_code: String(1000 + Math.floor(rnd() * 8999)),
    area_m2: round(rnd() * 5000, 2),
    length_m: round(rnd() * 500, 3),
    perimeter_m: round(rnd() * 800, 3),
    elevation_m: round(450 + rnd() * 900, 3),
    depth_m: round(rnd() * 4, 2),
    material: pick(rnd, MATERIALS),
    diameter_mm: pick(rnd, [50, 63, 90, 110, 160, 200, 250, 315, 400, 500]),
    year_built: 1950 + Math.floor(rnd() * 76),
    condition: 1 + Math.floor(rnd() * 5),
    survey_date: isoDate(rnd, 2015, 2026),
    surveyor: `Surveyor ${Math.floor(rnd() * 200) + 1}`,
    accuracy_class: pick(rnd, ['A', 'B', 'C', 'D']),
    survey_method: pick(rnd, METHODS),
    crs: 'EPSG:7801',
    source_document: `DOC-${pad(Math.floor(rnd() * 999_999), 6)}`,
    document_date: isoDate(rnd, 2000, 2026),
    permit_number: `PRM-${2000 + Math.floor(rnd() * 27)}-${pad(Math.floor(rnd() * 99_999), 5)}`,
    land_use: pick(rnd, LAND_USE),
    zoning: `Z${1 + Math.floor(rnd() * 9)}`,
    is_public: rnd() < 0.3,
    is_verified: rnd() < 0.7,
    tax_value_bgn: round(rnd() * 750_000, 2),
    notes: pick(rnd, ['', 'checked on site', 'needs re-survey', 'boundary disputed', 'imported from legacy map', 'verified by owner']),
    contact_email: `owner${ownerNo}@example.com`,
    contact_phone: `+359 2 ${pad(Math.floor(rnd() * 9_999_999), 7)}`,
    last_modified: `${isoDate(rnd, 2024, 2026)}T${pad(Math.floor(rnd() * 24), 2)}:${pad(Math.floor(rnd() * 60), 2)}:00Z`,
    revision: 1 + Math.floor(rnd() * 20),
  };
  return Object.fromEntries(Object.entries(all).slice(0, fields));
}

async function generateDxf(
  name: string,
  count: number,
  opts: { blocks?: number; seed?: number; spread?: number; attributes?: number } = {},
): Promise<number> {
  const rnd = mulberry32(opts.seed ?? 42);
  const attrRnd = mulberry32((opts.seed ?? 42) ^ 0x5eed);
  const spread = opts.spread ?? 2000;
  const blockCount = opts.blocks ?? 0;

  const blocks = Array.from({ length: blockCount }, (_, i) => ({
    name: `SYMBOL_${i}`,
    entities: [
      { type: 'CIRCLE', layer: '0', cx: 0, cy: 0, r: 1 } as Entity,
      { type: 'LINE', layer: '0', x1: -1.5, y1: 0, x2: 1.5, y2: 0 } as Entity,
    ],
  }));

  const writer = new DxfWriter(join(OUT_DIR, name));
  await writer.begin(blocks);

  const BATCH = 20_000;
  let written = 0;
  while (written < count) {
    const size = Math.min(BATCH, count - written);
    const batch: Entity[] = new Array(size);
    for (let i = 0; i < size; i++) {
      // Principle P5: a large share of real drawings is block instances, not unique geometry.
      if (blockCount > 0 && rnd() < 0.35) {
        const [bx, by] = clusteredPoint(rnd, spread);
        batch[i] = {
          type: 'INSERT',
          layer: 'UTILITIES',
          blockName: `SYMBOL_${Math.floor(rnd() * blockCount)}`,
          x: bx,
          y: by,
          rotationDeg: Math.floor(rnd() * 360),
        };
      } else {
        batch[i] = makeEntity(rnd, spread);
      }
      if (opts.attributes) {
        // A separate generator, so adding attributes does not change the geometry of a seed.
        batch[i]!.attributes = makeAttributes(attrRnd, written + i, batch[i]!.layer, opts.attributes);
      }
    }
    await writer.addMany(batch);
    written += size;
    if (count >= 1_000_000 && written % 1_000_000 === 0) {
      process.stdout.write(`  ${name}: ${(written / 1e6).toFixed(0)}M / ${(count / 1e6).toFixed(0)}M\n`);
    }
  }

  await writer.end();
  return writer.entityCount;
}

/** Hand-shaped fixture containing exactly one of every supported entity type. */
async function generateTiny(): Promise<number> {
  const writer = new DxfWriter(join(OUT_DIR, 'tiny.dxf'));
  await writer.begin([
    { name: 'MANHOLE', entities: [{ type: 'CIRCLE', layer: '0', cx: 0, cy: 0, r: 0.6 }] },
  ]);
  await writer.addMany([
    { type: 'POINT', layer: 'SURVEY', x: 500_100, y: 4_650_100, z: 123.456 },
    { type: 'LINE', layer: 'PARCELS', x1: 500_000, y1: 4_650_000, x2: 500_100, y2: 4_650_100 },
    { type: 'CIRCLE', layer: 'UTILITIES', cx: 500_050, cy: 4_650_050, r: 12.5 },
    { type: 'ARC', layer: 'UTILITIES', cx: 500_060, cy: 4_650_060, r: 8, startDeg: 0, endDeg: 90 },
    {
      type: 'LWPOLYLINE',
      layer: 'BUILDINGS',
      points: [[500_000, 4_650_000], [500_020, 4_650_000], [500_020, 4_650_015], [500_000, 4_650_015]],
      closed: true,
    },
    {
      type: 'LWPOLYLINE',
      layer: 'CONTOURS',
      points: [[500_030, 4_650_000], [500_050, 4_650_010], [500_070, 4_650_000]],
      bulges: [0.5, 0, 0],
    },
    { type: 'TEXT', layer: 'ANNOTATION', x: 500_010, y: 4_650_020, height: 2.5, value: 'PARCEL 001' },
    { type: 'INSERT', layer: 'UTILITIES', blockName: 'MANHOLE', x: 500_040, y: 4_650_040, rotationDeg: 30 },
  ]);
  await writer.end();
  return writer.entityCount;
}

/** Degenerate and hostile input. Import must survive all of it and report every rejection. */
async function generatePathological(): Promise<number> {
  const writer = new DxfWriter(join(OUT_DIR, 'pathological.dxf'));
  await writer.begin();
  await writer.addMany([
    { type: 'LINE', layer: 'DEGENERATE', x1: 10, y1: 10, x2: 10, y2: 10 },      // zero length
    { type: 'CIRCLE', layer: 'DEGENERATE', cx: 0, cy: 0, r: 0 },                 // zero radius
    { type: 'ARC', layer: 'DEGENERATE', cx: 0, cy: 0, r: 5, startDeg: 90, endDeg: 90 }, // zero sweep
    { type: 'LWPOLYLINE', layer: 'DEGENERATE', points: [[0, 0], [0, 0], [0, 0]] },      // duplicates
    { type: 'LWPOLYLINE', layer: 'DEGENERATE', points: [[0, 0], [10, 10], [0, 10], [10, 0]] }, // self-intersecting
    { type: 'POINT', layer: 'EXTREME', x: 1e15, y: -1e15, z: 1e-15 },            // near float64 limits
    { type: 'TEXT', layer: 'UNICODE', x: 0, y: 0, height: 1, value: 'Кадастър 地籍 ✓' },
    { type: 'INSERT', layer: 'MISSING', blockName: 'DOES_NOT_EXIST', x: 1, y: 1 }, // dangling reference
  ]);
  await writer.end();
  return writer.entityCount;
}

/**
 * Full-precision coordinates used by the bit-exact round-trip tests (guardrail G2).
 * If any layer of the stack rounds, reformats or float32-truncates, these values change.
 */
async function generatePrecision(): Promise<number> {
  const writer = new DxfWriter(join(OUT_DIR, 'precision.dxf'));
  await writer.begin();
  const coords: Array<[number, number]> = [
    [500123.45678901234, 4650321.104567891],
    [500123.4567890124, 4650321.104567892],
    [500123.45678901246, 4650321.1045678925],
    [0.1 + 0.2, 1e-15],
  ];
  await writer.addMany([
    { type: 'LWPOLYLINE', layer: 'PRECISION', points: coords },
    ...coords.map((c) => ({ type: 'POINT', layer: 'PRECISION', x: c[0], y: c[1], z: 12.345678901234567 }) as Entity),
  ]);
  await writer.end();
  return writer.entityCount;
}

/**
 * Reference coordinates for the TypeScript <-> Python parity test. The TypeScript registry is
 * the source of truth; pytest asserts pyproj agrees to within 1 mm.
 */
function generateCrsPoints(): number {
  const boxes: Record<string, [number, number, number, number]> = {
    'EPSG:3857': [-170, -70, 170, 70],
    'EPSG:32635': [24.5, 35, 29.5, 65],
    'EPSG:7801': [22.5, 41.3, 28.5, 44.1],
    'EPSG:27700': [-7, 50, 1.5, 58],
  };
  const rnd = mulberry32(1337);
  const systems: Record<string, Array<{ lonlat: [number, number]; projected: [number, number] }>> = {};
  let total = 0;

  for (const [code, box] of Object.entries(boxes)) {
    const entries: Array<{ lonlat: [number, number]; projected: [number, number] }> = [];
    for (let i = 0; i < 2500; i++) {
      const lon = box[0] + rnd() * (box[2] - box[0]);
      const lat = box[1] + rnd() * (box[3] - box[1]);
      const p = defaultRegistry.transform('EPSG:4326', code, [lon, lat]);
      entries.push({ lonlat: [lon, lat], projected: [p[0], p[1]] });
    }
    systems[code] = entries;
    total += entries.length;
  }

  writeFileSync(
    join(OUT_DIR, 'crs-points.json'),
    JSON.stringify({ generatedBy: '@wcad/geo-core', tolerance_m: 0.001, systems }, null, 0),
    'utf-8',
  );
  return total;
}

/**
 * Generalization cases for cross-implementation parity.
 *
 * The importer writes the geom_lod1..3 columns using a Python port of `simplify`, while the client
 * generalizes the working set with this TypeScript one. Two implementations of Douglas-Peucker
 * that differ even slightly make the backdrop and the working set draw the same geometry
 * differently — so the expected output is generated HERE, by the reference implementation, and the
 * Python side is asserted against it rather than against a second opinion.
 */
function generateSimplifyCases(): number {
  const rnd = mulberry32(20260823);
  const cases: Array<{
    name: string;
    tolerance: number;
    input: number[][];
    expected: number[][];
  }> = [];

  const shapes: Array<{ name: string; points: Coord2[] }> = [];

  // Straight line with collinear interior points: everything between the ends must collapse.
  shapes.push({
    name: 'collinear',
    points: Array.from({ length: 50 }, (_, i) => [i * 10, i * 10] as Coord2),
  });

  // Dense arc: the classic case where tolerance decides the vertex count.
  shapes.push({
    name: 'arc',
    points: Array.from({ length: 200 }, (_, i) => {
      const t = (i / 199) * Math.PI;
      return [500_000 + 300 * Math.cos(t), 4_650_000 + 300 * Math.sin(t)] as Coord2;
    }),
  });

  // Realistic surveyed polyline at full projected magnitude, where float64 cancellation bites.
  shapes.push({
    name: 'survey',
    points: Array.from({ length: 500 }, (_, i) => [
      500_000 + i * 1.37 + rnd() * 2,
      4_650_000 + Math.sin(i / 7) * 40 + rnd() * 2,
    ] as Coord2),
  });

  // Spike: a single far-off vertex must survive every tolerance.
  shapes.push({
    name: 'spike',
    points: [
      [0, 0],
      [10, 0],
      [20, 5000],
      [30, 0],
      [40, 0],
    ] as Coord2[],
  });

  // Duplicate consecutive points, which make the segment length zero.
  shapes.push({
    name: 'duplicates',
    points: [
      [0, 0],
      [0, 0],
      [10, 1],
      [10, 1],
      [20, 0],
    ] as Coord2[],
  });

  // Degenerate inputs that must round-trip untouched.
  shapes.push({ name: 'two-points', points: [[0, 0], [1, 1]] as Coord2[] });
  shapes.push({ name: 'single-point', points: [[5, 5]] as Coord2[] });

  for (const shape of shapes) {
    for (const tolerance of [...LOD_TOLERANCES, 0.5]) {
      cases.push({
        name: `${shape.name}@${tolerance}`,
        tolerance,
        input: shape.points.map((p) => [p[0], p[1]]),
        expected: simplify(shape.points, tolerance).map((p) => [p[0], p[1]]),
      });
    }
  }

  writeFileSync(
    join(OUT_DIR, 'simplify-cases.json'),
    JSON.stringify({ generatedBy: '@wcad/geo-core', cases }, null, 0),
    'utf-8',
  );
  return cases.length;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const entitiesArg = args.indexOf('--entities');
  const outArg = args.indexOf('--out');
  const attributesArg = args.indexOf('--attributes');
  mkdirSync(OUT_DIR, { recursive: true });

  if (entitiesArg !== -1) {
    const count = Number(args[entitiesArg + 1]);
    const attributes = attributesArg !== -1 ? Math.min(40, Number(args[attributesArg + 1]) || 40) : 0;
    const name = outArg !== -1 ? args[outArg + 1]! : `custom-${count}.dxf`;
    const started = Date.now();
    const n = await generateDxf(name, count, { blocks: Math.min(50_000, Math.floor(count / 200)), attributes });
    console.log(`${name}: ${n.toLocaleString()} entities in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    return;
  }

  const manifest: Record<string, number> = {};
  manifest['tiny.dxf'] = await generateTiny();
  manifest['pathological.dxf'] = await generatePathological();
  manifest['precision.dxf'] = await generatePrecision();
  manifest['small.dxf'] = await generateDxf('small.dxf', 10_000, { blocks: 50 });
  manifest['blocks.dxf'] = await generateDxf('blocks.dxf', 100_000, { blocks: 500, seed: 7 });
  manifest['crs-points.json'] = generateCrsPoints();
  manifest['simplify-cases.json'] = generateSimplifyCases();

  writeFileSync(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');

  for (const [name, count] of Object.entries(manifest)) {
    console.log(`  ${name.padEnd(20)} ${count.toLocaleString()} entities`);
  }
  console.log('\nmedium.dxf (500k) and large.dxf (10M) are generated on demand:');
  console.log('  pnpm fixtures:generate --entities 500000  --out medium.dxf');
  console.log('  pnpm fixtures:generate --entities 10000000 --out large.dxf');
  console.log('With 40 attribute fields per object (XDATA, application WCAD):');
  console.log('  pnpm fixtures:generate --entities 1000000 --attributes 40 --out attributes-1m.dxf');
}

void main();
