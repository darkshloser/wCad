// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ROLES, ROLE_DESCRIPTION, ROLE_LABEL, type Role, leavesNoOwner } from '@wcad/access/permissions';
import { type Api, ApiError, type Me, type Member, type ProjectSummary } from '../data/api.ts';

/**
 * Project members (access-control spec §3). Everyone in the project sees the list; owners (and
 * administrators) add people or groups, change roles and remove members. The last-owner rule is
 * explained before the request is sent, and enforced by the database regardless.
 */
export function MembersPanel(props: { api: Api; project: ProjectSummary; me: Me; canManage: boolean; onClose: () => void }) {
  const { api, project, canManage } = props;
  const [members, setMembers] = useState<Member[]>([]);
  const [groups, setGroups] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [type, setType] = useState<'user' | 'group'>('user');
  const [email, setEmail] = useState('');
  const [group, setGroup] = useState('');
  const [role, setRole] = useState<Role>('viewer');

  const reload = useCallback(async () => {
    try {
      setMembers(await api.members(project.id));
    } catch (err) {
      setError((err as Error).message);
    }
  }, [api, project.id]);

  useEffect(() => {
    void reload();
    if (canManage) void api.groups(project.id).then(setGroups).catch(() => setGroups([]));
  }, [reload, api, project.id, canManage]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const add = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api.post(`/projects/${project.id}/members`, type === 'user' ? { type, email, role } : { type, group, role });
      setEmail('');
    });
  };

  const changeRole = (m: Member, next: Role) => {
    if (leavesNoOwner(members, m, next)) {
      setError('A project must keep at least one owner. Make another member an owner first.');
      return;
    }
    void run(() => api.patch(`/projects/${project.id}/members/${m.principalType}/${encodeURIComponent(m.principal)}`, { role: next }));
  };

  const remove = (m: Member) => {
    if (leavesNoOwner(members, m, null)) {
      setError('A project must keep at least one owner. Make another member an owner first.');
      return;
    }
    void run(() => api.delete(`/projects/${project.id}/members/${m.principalType}/${encodeURIComponent(m.principal)}`));
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <section className="modal members" role="dialog" aria-modal="true" aria-labelledby="members-title">
        <header className="modal-header">
          <h2 id="members-title">Members — {project.name}</h2>
          <button onClick={props.onClose} aria-label="Close">
            ×
          </button>
        </header>

        {error && <p className="modal-error" role="alert">{error}</p>}

        <table className="members-table">
          <tbody>
            {members.map((m) => (
              <tr key={`${m.principalType}:${m.principal}`}>
                <td>
                  <div className="member-name">{m.principalType === 'group' ? `Group: ${m.principal}` : m.name ?? m.email ?? `User ${m.principal}`}</div>
                  {m.principalType === 'user' && m.email && <div className="member-email">{m.email}</div>}
                </td>
                <td>
                  {canManage ? (
                    <select
                      aria-label={`Role of ${m.email ?? m.principal}`}
                      value={m.role}
                      disabled={busy}
                      onChange={(e) => changeRole(m, e.target.value as Role)}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    ROLE_LABEL[m.role]
                  )}
                </td>
                <td>
                  {canManage && (
                    <button className="link-danger" disabled={busy} onClick={() => remove(m)}>
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {canManage && (
          <form className="members-add" onSubmit={add}>
            <h3>Add member</h3>
            <div className="members-add-row">
              <select aria-label="Member type" value={type} onChange={(e) => setType(e.target.value as 'user' | 'group')}>
                <option value="user">Person</option>
                <option value="group">Group</option>
              </select>
              {type === 'user' ? (
                <input
                  aria-label="Email"
                  type="email"
                  placeholder="name@company.com"
                  value={email}
                  required
                  onChange={(e) => setEmail(e.target.value)}
                />
              ) : (
                <select aria-label="Group" value={group} required onChange={(e) => setGroup(e.target.value)}>
                  <option value="">Choose a group</option>
                  {groups.map((g) => (
                    <option key={g} value={g}>
                      {g}
                    </option>
                  ))}
                </select>
              )}
              <select aria-label="Role" value={role} onChange={(e) => setRole(e.target.value as Role)}>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
              <button type="submit" className="primary" disabled={busy}>
                Add
              </button>
            </div>
            <p className="members-hint">{ROLE_DESCRIPTION[role]}.</p>
          </form>
        )}
      </section>
    </div>
  );
}
