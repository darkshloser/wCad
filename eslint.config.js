// wCAD — CAD/GIS Web Application
// Copyright (C) 2026 Geosoftware Ltd. All rights reserved.
// SPDX-License-Identifier: LicenseRef-Geosoftware-Proprietary
//
// Proprietary and confidential. Unauthorized copying, use, modification or distribution
// is prohibited. See the LICENSE file at the root of this repository.

import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

/**
 * Lint (`pnpm lint`, `.\wcad.ps1 lint`). Deliberately few rules: TypeScript's own checks
 * (`pnpm typecheck`) and the dependency rules (`pnpm depcruise`) do most of the work. These add:
 *
 * - max-lines: a file over 600 lines (blank lines and comments not counted) gets a warning — the
 *   sign that it should be split along its sections (CLAUDE.md, "Conventions").
 * - no-unused-vars: unused imports and variables are errors; prefix a deliberately unused one
 *   with `_`.
 * - React hooks: hooks only at the top level (error); missing effect dependencies (warning).
 */
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/test-results/**',
      '.pnpm-store/**',
      'apps/workers/**',
      'fixtures/**',
      '.harness/**',
    ],
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { '@typescript-eslint': tseslint.plugin, 'react-hooks': reactHooks },
    rules: {
      'max-lines': ['warn', { max: 600, skipBlankLines: true, skipComments: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true },
      ],
      'no-debugger': 'error',
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
);
