# @wcad/access — server-side access control

Shared by the API and the tile service (knowledge/access-control-spec.md).

| File | What is in it |
|---|---|
| `permissions.ts` | Roles and permissions (spec §3); also imported by the browser as `@wcad/access/permissions`. |
| `verify.ts`, `principal.ts` | Keycloak token check; the signed-in principal. |
| `userPool.ts` | Runs queries as the user (`withUser`, `userScopedPool`, transaction-local identity) or as a service. |

Tests: `test/`; `rls.integration.test.ts` checks row-level security as each role.
