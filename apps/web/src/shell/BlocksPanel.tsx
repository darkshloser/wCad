// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import { useEffect, useMemo, useState } from 'react';
import type { Api, BlockSummary, ProjectSummary } from '../auth/api.ts';

/**
 * The Blocks side panel (knowledge/block-management-spec.md §6): the project's block definitions
 * with how many references use each, used/unused, and those imported before exact definitions were
 * kept. A side panel, so the drawing stays the workspace.
 */
export function BlocksPanel(props: { api: Api; project: ProjectSummary; onClose: () => void }) {
  const [blocks, setBlocks] = useState<BlockSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');

  useEffect(() => {
    props.api
      .blocks(props.project.id)
      .then(setBlocks)
      .catch((err: Error) => setError(err.message));
  }, [props.api, props.project.id]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (blocks ?? []).filter((b) => !q || b.name.toLowerCase().includes(q));
  }, [blocks, query]);
  const unused = (blocks ?? []).filter((b) => b.references === 0).length;

  return (
    <aside className="properties blocks-panel" aria-label="Blocks">
      <div className="properties-header">
        <h2>Blocks</h2>
        <button onClick={props.onClose} aria-label="Close">
          ×
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {blocks === null && !error && <p className="muted-note">Loading…</p>}
      {blocks !== null && (
        <>
          <input className="blocks-search" placeholder="Search blocks" aria-label="Search blocks" value={query} onChange={(e) => setQuery(e.target.value)} />
          <p className="muted-note">
            {blocks.length} block definitions{unused > 0 ? `, ${unused} unused` : ''}.
          </p>
          <table className="import-table blocks-table">
            <thead>
              <tr>
                <th>Name</th>
                <th className="num">References</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((b) => (
                <tr key={b.id} className={b.references === 0 ? 'unused' : ''}>
                  <td>
                    {b.name}
                    {b.incomplete && (
                      <span className="block-flag" title="Imported before exact block definitions were kept: outline only. Import the drawing again for full detail.">
                        {' '}
                        incomplete
                      </span>
                    )}
                    {b.attributeTags.length > 0 && <div className="muted-note">Attributes: {b.attributeTags.join(', ')}</div>}
                  </td>
                  <td className="num">{b.references === 0 ? 'unused' : b.references.toLocaleString('en')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {shown.length === 0 && <p className="muted-note">No block matches.</p>}
        </>
      )}
    </aside>
  );
}
