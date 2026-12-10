# Pocket AI Lab — multi-surface product with Supabase backend (v0.1)

One product, three surfaces — **website, iOS, desktop** — sharing a single
account and backend so a user can sign in anywhere and see the same data. This
note records the intended architecture and what is implemented so far.

## Surfaces and hosting
| Surface | Frontend | Local/offline | Status |
|---|---|---|---|
| Website | Cloudflare (static site / Workers) — see PR #294, `cloudflare/website/` | n/a (online) | Website scaffold exists; the "Workers Builds" check deploys it |
| iOS | Native app (`ios/`, `packages/director/ios`) | On-device llama.cpp (Gate 2), local memory | On-device inference still a placeholder; needs physical Apple hardware/signing (owner-gated) |
| Desktop | Loopback web app via launcher (`scripts/desktop/`, `apps/web`) | Local llama + local file memory | Launcher exists; Win/macOS untested |

**Supabase is the shared backend, not the website host.** Supabase provides the
Postgres database, Auth (identity), REST/Realtime, and storage. The public
*website frontend* is hosted on Cloudflare (already in the tree). Each surface
talks to the **same Supabase project**, which is what makes one login work
everywhere.

## Shared identity (implemented)
`packages/intelligence/auth/SupabaseAuth.ts` is a dependency-free client for
Supabase's GoTrue auth REST API (`signUp`, `signInWithPassword`, `refreshSession`,
`getUser`, `signOut`). All three surfaces use it against one project, so the user
id is identical everywhere. `createSupabaseAuthFromEnv` returns `undefined` unless
`POCKET_SUPABASE_URL` + `POCKET_SUPABASE_KEY` (anon key) are set, so a surface
stays offline-first by default.

## Shared data (implemented for memory)
`packages/intelligence/memory/SupabaseMemoryStore.ts` persists consumer memory to
Supabase, namespaced per `owner`. Composition: **`owner` = the authenticated
user's id** from `SupabaseAuth`, so memory follows the account across surfaces.
Offline surfaces fall back to the local `FileMemoryStore`. The same adapter
pattern (interface + optional Supabase impl via PostgREST/`fetch`, offline-first
default) extends to other product data (e.g. project chats, PR #305).

## Identity is not authorization (hard boundary)
A Supabase session answers **"who is the user."** It never answers **"may this
consequential action run."** That remains APEX's job, enforced by the human-
approval gate (`DelegationGate` + `HumanApprovalBroker`). A session is never a
tool voucher, an APEX receipt, or `authorized: true`. The APEX authorization/RLS
contract (RLS v3.12) stays **source-gated**: it must be recovered verbatim before
any database-side authorization is implemented (see
`docs/implementation/apex-rls-v3.12-reconciliation.md`). The memory/auth adapters
deliberately store only application data and product identity, never that trust
contract.

## Build order (remaining)
1. **Auth (done):** shared GoTrue client. Next: wire a login surface into the web
   app and pass the user id as the memory `owner`.
2. **Data adapters:** extend the Supabase-backed pattern to project chats and
   other per-user product data behind existing interfaces.
3. **Session plumbing per surface:** token storage/refresh in web, iOS, desktop;
   offline fallback and re-sync on reconnect.
4. **APEX/RLS (blocked):** requires the owner's RLS v3.12 source before any
   database authorization, policies, or receipts are written.
5. **Owner-gated:** Supabase project credentials, Apple signing + a physical
   device for on-device iOS inference, and production deployment.

## What the owner must provide to go live
- A Supabase project URL and keys (anon key for client auth; a server key only
  where a trusted server component needs it).
- The RLS v3.12 source, before the APEX authorization layer is built.
- Apple developer account + device for real iOS on-device validation.
