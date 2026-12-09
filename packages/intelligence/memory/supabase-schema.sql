-- Pocket AI Lab — Supabase memory table.
--
-- Storage for consumer memory entries persisted by SupabaseMemoryStore. This is
-- APPLICATION DATA only, namespaced per `owner`. It is NOT the APEX
-- authorization / RLS v3.12 / receipt contract, which is source-gated and
-- intentionally unimplemented (see docs/implementation/apex-rls-v3.12-reconciliation.md).
-- The policy below is simple per-owner row scoping, not a trust boundary.

create table if not exists public.pocket_memory_entries (
  id          text primary key,
  owner       text not null,
  layer       text not null check (layer in ('working','episodic','semantic','procedural')),
  content     text not null,
  agent_id    text not null,
  task_id     text,
  verified    boolean not null default false,
  source_refs jsonb not null default '[]'::jsonb,
  created_at  timestamptz not null default now()
);

create index if not exists pocket_memory_entries_owner_created_idx
  on public.pocket_memory_entries (owner, created_at);

-- Optional per-owner row scoping. Enable if clients connect with a JWT whose
-- `sub` identifies the owner. With a service-role key (server-side), RLS is
-- bypassed and the application supplies `owner`. Adjust to your auth model.
--
-- alter table public.pocket_memory_entries enable row level security;
-- create policy pocket_memory_owner_rw on public.pocket_memory_entries
--   using (owner = auth.jwt() ->> 'sub')
--   with check (owner = auth.jwt() ->> 'sub');
