// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
import { describe, expect, it } from 'vitest';
import { HttpError, Router, bbox, fromDatabaseError, idParam } from '../src/http.ts';
import { RateLimiter, parseRegistration } from '../src/registration.ts';

describe('Router', () => {
  const h = async () => ({ status: 200 });
  const r = new Router().add('GET', '/projects/:id/members', h).add('DELETE', '/projects/:id/members/:type/:principal', h);

  it('matches and extracts parameters', () => {
    const m = r.match('GET', '/projects/12/members');
    expect(m.kind).toBe('found');
    if (m.kind === 'found') expect(m.params).toEqual({ id: '12' });
    const d = r.match('DELETE', '/projects/12/members/group/Survey%20team');
    if (d.kind === 'found') expect(d.params['principal']).toBe('Survey team');
  });

  it('distinguishes wrong method from unknown path', () => {
    expect(r.match('POST', '/projects/12/members').kind).toBe('method-not-allowed');
    expect(r.match('GET', '/nope').kind).toBe('not-found');
  });
});

describe('database errors → HTTP', () => {
  it('maps the access-control errors', () => {
    expect(fromDatabaseError({ code: '42501', message: 'forbidden' })?.status).toBe(403);
    expect(fromDatabaseError({ code: 'P0001', message: 'last_owner: …' })).toMatchObject({ status: 409, code: 'last_owner' });
    expect(fromDatabaseError({ code: '23505' })?.status).toBe(409);
    expect(fromDatabaseError(new Error('x'))).toBeNull();
  });
});

describe('input checks', () => {
  it('bbox and ids', () => {
    expect(bbox([0, 1, 2, 3])).toEqual([0, 1, 2, 3]);
    expect(() => bbox([2, 0, 1, 1])).toThrow(HttpError);
    expect(() => bbox(['a', 0, 1, 1])).toThrow(HttpError);
    expect(idParam('42')).toBe('42');
    expect(() => idParam('1;DROP TABLE')).toThrow(HttpError);
  });
});

describe('registration', () => {
  const good = { name: 'Ann Lee', email: 'ANN@Example.com', organisation: '', password: 'x'.repeat(12), consent: true };

  it('accepts a valid form and normalises it', () => {
    const r = parseRegistration(good);
    expect(r).toEqual({ ok: true, value: { email: 'ann@example.com', firstName: 'Ann', lastName: 'Lee', organisation: null, password: 'x'.repeat(12) } });
  });

  it('rejects each invalid field, consent included', () => {
    expect(parseRegistration({ ...good, name: 'A' })).toMatchObject({ ok: false, field: 'name' });
    expect(parseRegistration({ ...good, name: 'Dobromir' })).toMatchObject({ ok: false, field: 'name' });
    expect(parseRegistration({ ...good, email: 'nope' })).toMatchObject({ ok: false, field: 'email' });
    expect(parseRegistration({ ...good, password: 'short' })).toMatchObject({ ok: false, field: 'password' });
    expect(parseRegistration({ ...good, consent: 'yes' })).toMatchObject({ ok: false, field: 'consent' });
    expect(parseRegistration(null)).toMatchObject({ ok: false });
  });

  it('rate limiter allows N per window per key', () => {
    const rl = new RateLimiter(2, 1000);
    expect([rl.allow('a', 0), rl.allow('a', 1), rl.allow('a', 2), rl.allow('b', 2), rl.allow('a', 1001)]).toEqual([true, true, false, true, true]);
  });
});
