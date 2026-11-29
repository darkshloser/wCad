// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import type { Permission, Role } from '@wcad/access/permissions';
import type { ImportStatus } from '../import/importRules.ts';

/** A refused or failed API call, with the server's explanation. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly field: string | undefined;
  constructor(status: number, code: string, message: string, field?: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

export type TokenSource = () => Promise<string | null>;

/**
 * API call durations, for the status bar (knowledge/performance-and-sync-spec.md §1). Kept per
 * page; the last 200 calls.
 */
export const apiTimings = {
  samples: [] as number[],
  count: 0,
  record(ms: number): void {
    this.samples.push(ms);
    this.count++;
    if (this.samples.length > 200) this.samples.shift();
  },
  p95(): number {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
  },
};

/**
 * fetch() with a readable error when the server cannot be reached at all. The browser's own
 * message for that ("Failed to fetch") tells the user nothing.
 */
async function reach(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new ApiError(0, 'unreachable', "Can't reach the wCAD server. Check your connection, or try again in a moment.");
  }
}

export interface ProjectDetailSeq {
  /** The project's edit counter when it was opened (performance spec M, O). */
  readonly editSeq?: string;
  /** Tile cache epoch (migration 008): part of tile addresses, changes with every import or undo. */
  readonly tileEpoch?: string;
  /** Bounding box of all of the project's objects, for Zoom to data; null when empty. */
  readonly dataExtent?: BBox | null;
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly crs: string;
  readonly permissions: readonly Permission[];
}

export interface ProjectDetail extends ProjectSummary, ProjectDetailSeq {
  /** Tile grid parameters; null when the user may not see geometry (administrators). */
  readonly tiling: { readonly srid: number; readonly extent: BBox } | null;
}

export interface Member {
  readonly principalType: 'user' | 'group';
  readonly principal: string;
  readonly role: Role;
  readonly email: string | null;
  readonly name: string | null;
}

/** Quick-scan result of an uploaded file (import spec §1.1 step 2). */
export interface ImportAnalysis {
  readonly objects: number;
  readonly types: Readonly<Record<string, number>>;
  readonly unsupported: Readonly<Record<string, number>>;
  readonly layers: ReadonlyArray<{ name: string; objects: number; action: 'merge' | 'new'; projectLayer: string }>;
  readonly extent: BBox | null;
  readonly attributes: { readonly objects: number; readonly fields: readonly string[] };
  /** Block-management spec §3: blocks inside blocks (not supported), MINSERT grids, ATTRIB values. */
  readonly blocks?: {
    readonly nestedDefinitions: number;
    readonly nestedReferences: number;
    readonly minserts: number;
    readonly minsertCopies: number;
    readonly attributeValues: number;
  };
  readonly scanSeconds: number;
}

/** Result of a CSV check (import spec §8.1 step 4), in `ImportInfo.analysis` of a CSV import. */
export interface CsvAnalysis {
  readonly format: 'csv';
  readonly objects: number;
  readonly records: number;
  readonly valid: number;
  readonly invalid: number;
  readonly duplicates: number;
  readonly duplicateGroups: number;
  readonly willImport: number;
  readonly skippedEmpty: number;
  readonly errors: ReadonlyArray<{ row: number; reason: string; line: string }>;
  readonly errorsTruncated: boolean;
  readonly extent: BBox | null;
  readonly sourceExtent: BBox | null;
  readonly outsideArea: boolean;
  readonly sourceCrs: string;
  readonly targetCrs: string;
  readonly layer: string;
  readonly layerIsNew?: boolean;
}

export interface ImportReport {
  readonly format?: 'dxf' | 'csv';
  /** CSV: records in the file, invalid rows skipped, duplicates and how they were handled. */
  readonly records?: number;
  readonly invalid?: number;
  readonly duplicates?: number;
  readonly duplicateMode?: 'keep-all' | 'keep-first' | 'skip-all';
  readonly layer?: string;
  readonly nestedBlocks?: { readonly definitions: number; readonly references: number };
  readonly minserts?: number;
  readonly minsertCopies?: number;
  readonly withBlockAttributes?: number;
  readonly imported?: number;
  readonly seen?: number;
  readonly unsupported?: Readonly<Record<string, number>>;
  readonly failed?: Readonly<Record<string, number>>;
  readonly errors?: ReadonlyArray<{ type: string; reason: string; handle: string | null }>;
  readonly degraded?: number;
  readonly withAttributes?: number;
  readonly attributeErrors?: number;
  readonly attributesImported?: boolean;
  readonly transformation?: { from: string; to: string } | null;
  readonly curvesAsPolylines?: number;
  /** Objects whose texts or names had characters the file could not encode (import spec §2.9). */
  readonly unreadableTexts?: number;
  readonly layersCreated?: readonly string[];
  readonly extent?: BBox | null;
  readonly gridChanged?: boolean;
  readonly suggestOptimize?: boolean;
  readonly durationSeconds?: number;
  readonly cancelled?: boolean;
  readonly removed?: number;
  readonly undo?: { removed: number; kept: number; keepEdited: boolean };
  readonly error?: string;
}

export interface ImportInfo {
  readonly id: string;
  readonly fileName: string;
  readonly fileBytes: number;
  readonly status: ImportStatus;
  readonly analysis: ImportAnalysis | null;
  readonly sourceCrs: string | null;
  readonly targetCrs: string;
  readonly report: ImportReport | null;
  readonly cancelRequested: boolean;
  readonly fileKept: boolean;
  readonly createdByName: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly undoneByName: string | null;
  readonly undoneAt: string | null;
  readonly progress: { readonly stage: string | null; readonly done: number; readonly total: number };
  readonly format: 'dxf' | 'csv';
}

/** A block definition in the Blocks panel (block-management spec §6). */
export interface BlockSummary {
  readonly id: string;
  readonly name: string;
  readonly references: number;
  readonly entityCount: number;
  /** Imported before exact definitions were kept: outline only. */
  readonly incomplete: boolean;
  readonly attributeTags: readonly string[];
}

/** One ATTRIB value of a block reference (spec §2.2). */
export interface BlockAttribute {
  readonly tag: string;
  readonly value: string;
  readonly invisible?: boolean;
}

export interface Me {
  readonly id: string;
  readonly email: string | null;
  readonly name: string | null;
  readonly groups: readonly string[];
  readonly isAdmin: boolean;
}

/** Thin JSON client for the wCAD API. Every call carries the current access token. */
export class Api {
  readonly #base: string;
  readonly #token: TokenSource;

  constructor(baseUrl: string, token: TokenSource) {
    this.#base = baseUrl.replace(/\/+$/, '');
    this.#token = token;
  }

  get<T>(path: string): Promise<T> {
    return this.#call<T>('GET', path);
  }
  post<T>(path: string, body: unknown): Promise<T> {
    return this.#call<T>('POST', path, body);
  }
  patch<T>(path: string, body: unknown): Promise<T> {
    return this.#call<T>('PATCH', path, body);
  }
  delete<T>(path: string): Promise<T> {
    return this.#call<T>('DELETE', path);
  }

  me = () => this.get<Me>('/me');
  projects = async () => (await this.get<{ projects: ProjectSummary[] }>('/projects')).projects;
  project = (id: string) => this.get<ProjectDetail>(`/projects/${id}`);
  createProject = (name: string, crs: string) => this.post<{ id: string }>('/projects', { name, crs });
  members = async (id: string) => (await this.get<{ members: Member[] }>(`/projects/${id}/members`)).members;
  groups = async (id: string) => (await this.get<{ groups: string[] }>(`/projects/${id}/groups`)).groups;

  // Import into the current project (knowledge/import-into-project-spec.md).
  imports = async (projectId: string) => (await this.get<{ imports: ImportInfo[] }>(`/projects/${projectId}/imports`)).imports;
  importInfo = (projectId: string, importId: string) => this.get<ImportInfo>(`/projects/${projectId}/imports/${importId}`);
  startImport = (projectId: string, importId: string, sourceCrs: string, attributes: boolean) =>
    this.post<{ status: string }>(`/projects/${projectId}/imports/${importId}/start`, { sourceCrs, attributes });
  /** CSV: check the whole file with these options (spec §8.1 step 4). */
  analyseImport = (projectId: string, importId: string, sourceCrs: string, options: unknown) =>
    this.post<{ status: string }>(`/projects/${projectId}/imports/${importId}/analyse`, { sourceCrs, options });
  layers = async (projectId: string) => (await this.get<{ layers: Array<{ id: string; name: string }> }>(`/projects/${projectId}/layers`)).layers;
  /** The full error report of a CSV check, as a file to save. */
  errorReport = async (projectId: string, importId: string): Promise<Blob> => {
    const token = await this.#token();
    const res = await fetch(this.url(`/projects/${projectId}/imports/${importId}/error-report`), {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new ApiError(res.status, 'error_report', res.status === 404 ? 'The error report is no longer available.' : `Download failed (${res.status}).`);
    return res.blob();
  };
  cancelImport = (projectId: string, importId: string) => this.post<{ status: string }>(`/projects/${projectId}/imports/${importId}/cancel`, {});
  /** The project's block definitions with reference counts (block-management spec §6). */
  blocks = async (projectId: string) => (await this.get<{ blocks: BlockSummary[] }>(`/projects/${projectId}/blocks`)).blocks;
  /** A block reference's ATTRIB values — Owners only (spec §5). */
  blockAttributes = async (projectId: string, elementId: string) =>
    (await this.get<{ attributes: BlockAttribute[] }>(`/projects/${projectId}/elements/${elementId}/block-attributes`)).attributes;
  undoPreview = (projectId: string, importId: string) =>
    this.get<{ objects: number; edited: number }>(`/projects/${projectId}/imports/${importId}/undo-preview`);
  undoImport = (projectId: string, importId: string, keepEdited: boolean) =>
    this.post<{ status: string }>(`/projects/${projectId}/imports/${importId}/undo`, { keepEdited });

  /** Absolute API address for a path (used by the working-copy loader, which fetches itself). */
  url(path: string): string {
    return `${this.#base}${path}`;
  }

  token(): Promise<string | null> {
    return this.#token();
  }

  async #call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await this.#token();
    const t0 = performance.now();
    const res = await reach(`${this.#base}${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    apiTimings.record(performance.now() - t0);
    if (!res.ok) {
      throw new ApiError(
        res.status,
        String(data['error'] ?? 'error'),
        String(data['message'] ?? `Request failed (${res.status})`),
        typeof data['field'] === 'string' ? data['field'] : undefined,
      );
    }
    return data as T;
  }
}

/** Registration is the one call made without a token. */
export async function register(baseUrl: string, body: Record<string, unknown>): Promise<void> {
  const res = await reach(`${baseUrl.replace(/\/+$/, '')}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.ok) return;
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  throw new ApiError(
    res.status,
    String(data['error'] ?? 'error'),
    String(data['message'] ?? 'Registration failed. Try again.'),
    typeof data['field'] === 'string' ? data['field'] : undefined,
  );
}
