# Authentication, project rights and GDPR — specification

Status: **written 2026-11-19 from the plan the product owner approved ("execute the plan"),
implemented; review welcome.** Open decisions were taken as recommended: Keycloak bundled, the
four roles below, group grants supported, layer-level rights deferred (the data model allows them).

Implementation: identity in `docker/keycloak/`, database rules in
`docker/postgis/migrations/002_access_control.sql`, shared logic in `packages/access/`, API in
`apps/api/`, tile checks in `apps/tiles/`, sign-in and screens in `apps/web/`.

This document is the source of truth. If the code and this spec disagree, the code is wrong unless
this spec is updated first.

---

## 1. Identity

- Users sign in through **Keycloak** (OpenID Connect, Authorization Code flow with PKCE). wCAD never
  sees or stores a password, except passing a new user's chosen password straight to Keycloak
  during registration.
- Keycloak provides password rules (minimum 12 characters, not the username or email), brute-force
  lockout, password reset and, when the customer wants it, two-factor authentication and
  Active Directory / LDAP sign-in — all configured in its admin console without code changes.
- **Pages:** `/` landing, `/register` registration, `/app` the application. Opening `/app` without a
  session sends the user to the Keycloak sign-in page and back.
- **Registration:** the wCAD Register page collects full name (**first and family name required** —
  Keycloak's user profile requires a last name and would otherwise interrupt the first sign-in to ask
  for it), email, organisation (optional), password and consent, and the API creates the account in
  Keycloak (at most 5 attempts per address per 10 minutes). The user is then sent to sign in.
- A newly registered user is a member of **no project**: they see an empty project list until they
  create a project (becoming its Owner) or an Owner/administrator adds them to one.
- **Sign out** ends the Keycloak session and returns to the landing page.
- Access tokens are short-lived and kept in browser memory only, never in storage.

## 2. System administrator

- Users with the Keycloak realm role **`wcad-admin`** can see every project and manage its members
  (for example to give an imported or orphaned project an owner).
- An administrator does **not** automatically see geometry or attributes: for that they add
  themselves as a member like anyone else, so their access is visible in the member list and audit.

## 3. Projects and roles

- Creating a project makes the creator its **Owner**.
- Members are users, or Keycloak **groups** (everyone in the group gets the role). A user's rights in
  a project are the union of their own role and all their groups' roles.

| Permission | Owner | Editor | Viewer | Geometry viewer |
|---|---|---|---|---|
| See the project and its member list | ✓ | ✓ | ✓ | ✓ |
| See geometry | ✓ | ✓ | ✓ | ✓ |
| See attributes | ✓ | ✓ | ✓ | – |
| Create, edit and delete objects and attributes | ✓ | ✓ | – | – |
| Manage members and roles | ✓ | – | – | – |
| Delete the project | ✓ | – | – | – |
| GDPR tools (audit log, attribute search and erasure) | ✓ | – | – | – |

### Owner rules

- A project always has **at least one Owner who is a user** (not a group). Removing or demoting the
  last user-Owner is refused; ownership is handed over by first making someone else an Owner.
- Only Owners (and system administrators) add, change or remove members.

## 3.1 Block attributes (block-management spec §5, agreed 2026-11-28)

- A block reference's ATTRIB values, and a block definition's attribute prompts and default values,
  are visible to the project's **Owners only** (not Editors, Viewers or Geometry viewers). The
  database enforces it: those columns are not readable by `wcad_app`; definer functions check the
  Owner role and audit each read.

## 4. Enforcement — three layers

1. **Screens** hide what the user may not do (drawing tools for viewers, attributes for geometry
   viewers, the Members screen for non-owners). Convenience only, not security.
2. **API and tile service** verify the Keycloak token on every request (signature, issuer, audience,
   expiry) and refuse requests without the needed permission.
3. **Database** — the API and tile service connect as a restricted role (`wcad_app`) subject to
   PostgreSQL **row-level security**: every query runs with the user's identity, and the database
   itself returns only rows of projects the user may see and accepts only writes they may make.
   **Attributes** are additionally protected by column privileges: `wcad_app` cannot read the
   attribute column at all; attributes are read only through a database function that checks the
   *See attributes* permission and records the access. A geometry viewer therefore never receives
   attributes — not in objects, tiles, exports or errors — even if the application had a bug.

Import workers and migrations use the database owner role and are not exposed to users.

## 5. GDPR

wCAD's customer is normally the data controller; these tools let them meet their obligations.

| Need | Feature |
|---|---|
| Access limited to those who need it | §3 roles, §4 enforcement; Geometry viewer role for "drawing without personal data" |
| Accountability | **Audit log** of attribute reads and changes, member changes, project creation/deletion and GDPR actions; who, what, when — by user id, not name |
| Retention | Audit entries older than the configured period (`AUDIT_RETENTION_DAYS`, default 365) are purged automatically |
| Right of access (users) | `GET /me/export`: the user's account data, memberships and their audit entries |
| Right to erasure (users) | `DELETE /me`: removes the user's memberships (refused while they are the last Owner of a project) and anonymises their account record; the Keycloak account is deleted by an administrator or via Keycloak |
| Right to erasure / rectification (data subjects in drawings) | Owners can **search attributes** for a name or identifier and **erase** the attributes of chosen objects, including the copies kept in the change history |
| Consent | Registration requires accepting the terms and privacy notice; the time and notice version are stored |
| Data minimisation | wCAD stores the Keycloak user id, email and display name only; attributes are fetched only when the Properties panel is opened |
| Security of processing | Tokens checked on every request; database-level enforcement; TLS and disk encryption are deployment requirements (see README "Production checklist") |
| Cookies | Only Keycloak's essential sign-in session cookie; no tracking, no consent banner needed |

## 6. How the browser reaches the services

- The browser only makes requests to **its own origin** (the address of the wCAD page). Cross-port or
  cross-site requests are blocked by some browsers and shields even when CORS is correct, so:

  | Path on the wCAD origin | Forwarded to |
  |---|---|
  | `/api/…` | API (path without `/api`) |
  | `/tile-service/…` | tile service (path without `/tile-service`) |
  | `/idp/…` | Keycloak — used only for the token call (`VITE_OIDC_TOKEN_URL`) |

- Sign-in, registration on Keycloak and sign-out are **page navigations** to Keycloak itself
  (`VITE_OIDC_AUTHORITY`); the token issuer stays the public Keycloak URL (`KC_HOSTNAME`).
- In development the Vite dev server does the forwarding (`apps/web/vite.config.ts`). **Production
  must provide the same paths on its reverse proxy.**
- Behind the proxy the API takes the client address for rate limiting from the last
  `X-Forwarded-For` hop, only when `TRUST_PROXY=1`.
- Keycloak keeps its data in its own `keycloak` database on the PostGIS server; the PostGIS health
  check creates it when missing.

## 7. Not yet (planned)

- Layer-level rights (a role limited to some layers).
- Attribute-field-level rights.
- Real-time collaboration rooms and live presence (Phase 7).
- A themed Keycloak sign-in page matching the landing page.
