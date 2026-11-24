// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import type { PoolClient } from 'pg';
import { beginAs, sqlLiteral, transactionPool } from '../src/userPool.ts';

describe('identity in one round trip (performance spec B)', () => {
  it('escapes literals like pg does', () => {
    expect(sqlLiteral('42')).toBe("'42'");
    expect(sqlLiteral("o'brien")).toBe("'o''brien'");
    expect(sqlLiteral('a\\b')).toBe(" E'a\\\\b'");
    expect(sqlLiteral('["Survey team"]')).toBe('\'["Survey team"]\'');
  });

  it('begins the transaction and sets a transaction-local identity in one statement', () => {
    const sql = beginAs({ userId: '7', groups: ["Bob's team"], isAdmin: false }, { readOnly: true });
    expect(sql.startsWith('BEGIN READ ONLY; ')).toBe(true);
    expect(sql).toContain("set_config('app.user_id', '7', true)");
    expect(sql).toContain(`set_config('app.user_groups', '["Bob''s team"]', true)`);
    expect(sql).toContain("set_config('app.user_admin', 'off', true)");
    expect(sql).not.toMatch(/,\s*false\)/); // never session-level
  });

  it('turns a nested store transaction into a savepoint', async () => {
    const seen: string[] = [];
    const client = { query: async (text: string) => (seen.push(text), { rows: [] }), release: () => undefined } as unknown as PoolClient;
    const pool = transactionPool(client);
    const nested = await pool.connect();
    await nested.query('BEGIN');
    await nested.query('SELECT 1');
    await nested.query('ROLLBACK');
    await nested.query('BEGIN');
    await nested.query('COMMIT');
    nested.release();
    expect(seen).toEqual([
      'SAVEPOINT wcad_nested',
      'SELECT 1',
      'ROLLBACK TO SAVEPOINT wcad_nested',
      'SAVEPOINT wcad_nested',
      'RELEASE SAVEPOINT wcad_nested',
    ]);
  });
});
