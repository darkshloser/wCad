# Keycloak (identity provider)

Keycloak stores its data in its own database, `keycloak`, on the same PostGIS server as wCAD (created
by the PostGIS health check whenever it is missing — see `docker-compose.yml`). `realm/wcad-realm.json` is imported the **first** time
Keycloak starts on an empty `keycloak` database (`--import-realm` skips a realm that already
exists). To re-import after editing the file: `.\wcad.ps1 keycloak-reset`, which drops the
`keycloak` database (wCAD's `wcad` database is untouched).

Admin console: http://localhost:8080/admin — `admin` / `admin` (`KEYCLOAK_ADMIN_PASSWORD` in `.env`).
Choose the **wcad** realm (top-left drop-down) to manage wCAD's users, groups and settings.

Development only: the users below and their password `wcad-dev-password` exist for local testing.
Delete them, the `wcad-bench` client, and change the admin password and client secrets before any
real use.

| User | Purpose |
|---|---|
| `admin@wcad.local` | Realm role `wcad-admin`: sees every project, manages members |
| `owner@wcad.local` | Owns projects they create |
| `editor@wcad.local` | Member of the group *Survey team* |
| `viewer@wcad.local` | For testing the Viewer role |
| `geometry@wcad.local` | For testing the Geometry viewer role |
