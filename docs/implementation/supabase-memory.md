# Supabase memory connection

An optional, opt-in cloud backend for consumer **memory**, so memory can persist
across devices/restarts in a Supabase (Postgres) project instead of a local file.

Code: `packages/intelligence/memory/SupabaseMemoryStore.ts`
(schema: `supabase-schema.sql`), wired into the web app at
`apps/web/memoryRuntime.ts`. Re-exported from `packages/intelligence/index.ts`.

## Scope boundary (important)
This persists **application data only** — user-saved memory entries, namespaced
per `owner`. It is **not** the APEX authorization / RLS v3.12 / receipt contract,
which is source-gated and intentionally unimplemented (see
`docs/implementation/apex-rls-v3.12-reconciliation.md`). The store grants no
permission, verifies no signature, and never sets `authorized`. Entries load with
their stored `verified` flag unchanged, exactly like `FileMemoryStore`.

## Design
- Implements the existing `MemoryStore` interface (`load`/`save`), so it drops in
  wherever `FileMemoryStore` is used — no new store abstraction.
- Talks to Supabase **PostgREST** over HTTP with the platform `fetch`; **no new
  dependency**. The key is a host secret and is never exposed to the browser.
- **Offline-first preserved:** the default remains the local file store.
  `createSupabaseMemoryStoreFromEnv` returns `undefined` unless both
  `POCKET_SUPABASE_URL` and `POCKET_SUPABASE_KEY` are set, so nothing is sent to
  Supabase unless the host opts in.
- Whole-array save semantics mirror the file store: upsert all current entries,
  then prune this owner's rows that are no longer present (upsert first, so a
  later failure never drops current data). Memory mutations are serialized by
  `MemoryManager`, so the upsert/prune pair is effectively single-writer.

## Enabling it
1. Create the table in your Supabase project: run `supabase-schema.sql` in the
   SQL editor (or `psql`).
2. Configure the host (never the browser):
   ```bash
   # POCKET_SUPABASE_OWNER is optional (defaults to "default").
   # POCKET_SUPABASE_TABLE is optional (defaults to "pocket_memory_entries").
   POCKET_SUPABASE_URL=https://<project>.supabase.co \
   POCKET_SUPABASE_KEY=<service-role-or-anon-key> \
   POCKET_SUPABASE_OWNER=<user-or-tenant-id> \
   POCKET_SUPABASE_TABLE=pocket_memory_entries \
   npm run start:web
   ```
3. With no Supabase env set, the app uses the local file store as before.

**Owner-provided secret:** going live needs your Supabase project URL and API
key. The code is complete and tested against a fake PostgREST; the only missing
piece to connect a real instance is that credential, supplied via env above.

## Tests
`npm test` runs `SupabaseMemoryStore.test.ts` (under the memory vitest project):
round-trip through `MemoryManager`, whole-array prune, per-owner namespacing,
header/owner-scoping assertions, non-2xx error handling, and the offline-first
env-factory default.

## Known limitations
- Single-writer assumption (fine for the app's serialized memory mutations); it is
  not a general multi-writer sync protocol.
- No encryption at rest beyond what the Supabase project provides; do not store
  secrets in memory entries (same guidance as the local store).
- RLS on the table is optional owner-scoping for your auth model, not an APEX
  trust boundary.
