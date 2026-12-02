// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { Root } from './Root.tsx';
import './styles.css';
import { cellPrepMode } from './experiment.ts';

cellPrepMode(); // EXPERIMENT: read `?prep=` before the address changes

const el = document.getElementById('root');
if (!el) throw new Error('Root element missing');
createRoot(el).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
