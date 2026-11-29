// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useRef, useState } from 'react';
import { ROLE_LABEL, type Role } from '@wcad/access/permissions';
import type { Me, ProjectSummary } from '../auth/api.ts';

/** Highest role implied by a permission list, for display. */
export function roleFromPermissions(perms: readonly string[]): Role | null {
  if (perms.includes('manage') && perms.includes('edit')) return 'owner';
  if (perms.includes('edit')) return 'editor';
  if (perms.includes('view_attributes')) return 'viewer';
  if (perms.includes('view_geometry')) return 'geometry_viewer';
  return null;
}

/** Project and account bar above the CAD toolbar. */
export function TopBar(props: {
  project: ProjectSummary;
  me: Me;
  onSwitchProject: () => void;
  onMembers: () => void;
  onSignOut: () => void;
  onExportMyData: () => void;
  /** Shown to people who may edit (import spec §1.1). */
  onImport?: () => void;
  onImports: () => void;
  /** Opens the Blocks side panel (block-management spec §6). */
  onBlocks?: () => void;
  /** A running import or undo, shown as a chip that opens the Imports panel. */
  importChip?: string | null;
}) {
  const role = roleFromPermissions(props.project.permissions);
  return (
    <div className="topbar">
      <span className="topbar-brand">wCAD</span>
      <Dropdown
        label={
          <>
            <span className="topbar-project">{props.project.name}</span>
            <span className="topbar-role">{role ? ROLE_LABEL[role] : props.me.isAdmin ? 'Administrator' : ''}</span>
          </>
        }
        ariaLabel="Project"
      >
        {(close) => (
          <>
            <button role="menuitem" onClick={() => (close(), props.onMembers())}>
              Members…
            </button>
            {props.onImport && (
              <button role="menuitem" onClick={() => (close(), props.onImport!())}>
                Import…
              </button>
            )}
            <button role="menuitem" onClick={() => (close(), props.onImports())}>
              Imports…
            </button>
            <button role="menuitem" onClick={() => (close(), props.onSwitchProject())}>
              Switch project
            </button>
          </>
        )}
      </Dropdown>
      {props.onImport && (
        // One Import for every format (import spec §8): DXF, CSV/TXT points, later others.
        <button className="topbar-import" onClick={props.onImport} title="Import DXF or CSV/TXT points into this project">
          Import
        </button>
      )}
      {props.onBlocks && (
        <button className="topbar-import" onClick={props.onBlocks} title="The project's block definitions">
          Blocks
        </button>
      )}
      {props.importChip && (
        <button className="import-chip" onClick={props.onImports} title="Open the project's imports">
          <span className="import-chip-dot" aria-hidden="true" /> {props.importChip}
        </button>
      )}
      <span className="topbar-spacer" />
      <Dropdown label={<span>{props.me.name ?? props.me.email ?? 'Account'}</span>} ariaLabel="Account" align="right">
        {(close) => (
          <>
            <div className="menu-heading">{props.me.email}</div>
            <button role="menuitem" onClick={() => (close(), props.onExportMyData())}>
              Export my data
            </button>
            <button role="menuitem" onClick={() => (close(), props.onSignOut())}>
              Sign out
            </button>
          </>
        )}
      </Dropdown>
    </div>
  );
}

export function Dropdown(props: {
  label: React.ReactNode;
  ariaLabel: string;
  align?: 'left' | 'right';
  children: (close: () => void) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  return (
    <div className="dropdown" ref={root}>
      <button className="dropdown-button" aria-haspopup="menu" aria-expanded={open} aria-label={props.ariaLabel} onClick={() => setOpen((o) => !o)}>
        {props.label} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className={`dropdown-menu context-menu ${props.align === 'right' ? 'align-right' : ''}`} role="menu">
          {props.children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}
