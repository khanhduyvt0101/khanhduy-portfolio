---
name: kit-data
description: Use when adding tables, tenancy, migrations or a data store.
---

# kit-data

Use when you add a table or a store, scope data per tenant, write a migration, or consider another database.
Rules: `kit/core/docs/standards/appcore.md` (data); backups: `storage.md`.

## 1. Pick the store

Worker -> D1; Bun server or bot -> one SQLite file in WAL mode; Drizzle and drizzle-kit; one store per purpose.
Postgres only on a trigger (vector or heavy full-text search, more than one writer process, D1 nearing its cap).
No new Redis; Durable Objects only for realtime or per-entity coordination.

Declare every store in `kit.config.ts`:

    stores: [{ id: "main", kind: "d1", ref: "<database name>" }, { id: "bot", kind: "sqlite", ref: "/var/lib/<p>/bot.db" }]

The backup vault reads this list; `kit doctor` reports a product without it (`stores-undeclared`).

## 2. Tenancy

1. One `resolveScope(req)` per app (template `server/lib/resolve-scope.ts`): returns `{ kind, id }` from the
   verified session, API key or membership (user, org, guild, shop, couple, device). Never from a body, query or
   header the client controls.
2. Every tenant table has the owner column and an index on it; unique keys, caches and jobs include the owner.
3. Every query of tenant data filters by the resolved scope; a lookup by id also matches the owner.
4. One cross-tenant denial test per app (critical flow): tenant A reads, updates and deletes tenant B's resource
   by id -> denied and B unchanged; A on its own resource -> allowed. Explicitly shared resources get an allow test
   (a member reads, a non-member does not).

## 3. Migrations

- One journal and one migration owner per store; never replay another journal.
- Order: expand (add nullable column or table) -> API reads and writes both -> clients; contract (drop) only after
  old writers and rollback builds are gone. One migration per change.
- Backup or restore point before a production migration (the web deploy does it for D1).

## Not built

A shared DB package, database per tenant, row-level security, moves off an existing Postgres.
