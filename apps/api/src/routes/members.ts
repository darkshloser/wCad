// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { isRole } from '@wcad/access';
import { HttpError, idParam, obj, ok, str } from '../http.ts';
import type { RouteContext } from './context.ts';

/** Project members and groups (access-control spec §3); every change clears the rights cache. */
export function addMemberRoutes(ctx: RouteContext): void {
  const { router, authed, inProject, forgetRights } = ctx;
  const { directory } = ctx.deps;

  router.add('GET', '/projects/:id/members', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const rows = await inProject(auth, id, 'view', async (c) =>
      (await c.query('SELECT * FROM app_project_members($1)', [id])).rows,
    );
    return ok({
      members: rows.map((r) => ({
        principalType: r.principal_type,
        principal: r.principal,
        role: r.role,
        email: r.email,
        name: r.display_name,
        addedAt: r.added_at,
      })),
    });
  }));

  router.add('GET', '/projects/:id/groups', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    await inProject(auth, id, 'manage', async () => undefined);
    return ok({ groups: await directory.listGroups() });
  }));

  router.add('POST', '/projects/:id/members', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const b = obj(req.body);
    const role = b['role'];
    if (!isRole(role)) throw new HttpError(400, 'bad_request', 'Unknown role.');
    const type = b['type'] === 'group' ? 'group' : 'user';

    const member = await inProject(auth, id, 'manage', async (c) => {
      let principal: string;
      let label: string;
      if (type === 'group') {
        principal = str(b['group'], 'Group', { max: 200 });
        const groups = await directory.listGroups();
        if (!groups.includes(principal)) throw new HttpError(404, 'not_found', `There is no group called "${principal}".`);
        label = principal;
      } else {
        const email = str(b['email'], 'Email', { max: 254 }).toLowerCase();
        const found = (await c.query('SELECT id::text FROM app_find_user($1, $2)', [id, email])).rows[0];
        if (found) {
          principal = found.id as string;
        } else {
          // Not signed in to wCAD yet: look the person up in Keycloak and register them here.
          const kc = await directory.findUserByEmail(email);
          if (!kc) throw new HttpError(404, 'not_found', 'No account with that email. Ask them to register first.');
          principal = String((await c.query('SELECT app_upsert_user($1, $2, $3) AS id', [kc.id, kc.email, kc.name])).rows[0].id);
        }
        label = email;
      }
      await c.query(
        'INSERT INTO project_members (project_id, principal_type, principal, role, added_by) VALUES ($1, $2, $3, $4, $5)',
        [id, type, principal, role, auth.ctx.userId],
      );
      await c.query("SELECT app_audit($1, 'member.added', NULL, $2)", [id, { type, principal, role }]);
      return { principalType: type, principal, role, label };
    });
    forgetRights(id);
    return ok(member, 201);
  }));

  router.add('PATCH', '/projects/:id/members/:type/:principal', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const type = req.params['type'] === 'group' ? 'group' : 'user';
    const principal = req.params['principal']!;
    const role = obj(req.body)['role'];
    if (!isRole(role)) throw new HttpError(400, 'bad_request', 'Unknown role.');
    await inProject(auth, id, 'manage', async (c) => {
      const r = await c.query(
        'UPDATE project_members SET role = $4 WHERE project_id = $1 AND principal_type = $2 AND principal = $3',
        [id, type, principal, role],
      );
      if (r.rowCount !== 1) throw new HttpError(404, 'not_found', 'Member not found.');
      await c.query("SELECT app_audit($1, 'member.role_changed', NULL, $2)", [id, { type, principal, role }]);
    });
    forgetRights(id);
    return ok({ principalType: type, principal, role });
  }));

  router.add('DELETE', '/projects/:id/members/:type/:principal', authed(async (req, auth) => {
    const id = idParam(req.params['id']);
    const type = req.params['type'] === 'group' ? 'group' : 'user';
    const principal = req.params['principal']!;
    await inProject(auth, id, 'manage', async (c) => {
      const r = await c.query('DELETE FROM project_members WHERE project_id = $1 AND principal_type = $2 AND principal = $3', [
        id,
        type,
        principal,
      ]);
      if (r.rowCount !== 1) throw new HttpError(404, 'not_found', 'Member not found.');
      await c.query("SELECT app_audit($1, 'member.removed', NULL, $2)", [id, { type, principal }]);
    });
    forgetRights(id);
    return ok({ status: 'removed' });
  }));
}
