// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import type { BBox } from '@wcad/geo-core';
import type { Permission, Role } from '@wcad/access/permissions';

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
