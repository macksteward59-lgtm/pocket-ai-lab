/**
 * Supabase-backed durable memory store.
 *
 * An optional, opt-in `MemoryStore` backend (see MemoryManager) that persists
 * consumer memory to a Supabase (PostgREST) table over HTTP. It uses the
 * platform `fetch` and adds no dependency; the browser never sees it. Offline-
 * first is preserved: the default remains the in-memory / `FileMemoryStore`
 * backend, and `createSupabaseMemoryStoreFromEnv` returns `undefined` unless the
 * host explicitly configures it.
 *
 * Scope boundary: this persists *application data* (user-saved memory entries),
 * namespaced per `owner`. It is NOT the APEX authorization/RLS/receipt layer.
 * That contract (RLS v3.12) is source-gated and intentionally unimplemented; see
 * docs/implementation/apex-rls-v3.12-reconciliation.md. Nothing here grants
 * permission, verifies a signature, or sets `authorized`. Entries load with their
 * stored `verified` flag unchanged, exactly like FileMemoryStore.
 */
import type { MemoryEntry, MemoryStore } from "./MemoryManager";

export class SupabaseMemoryStoreError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SupabaseMemoryStoreError";
  }
}

export interface SupabaseMemoryStoreOptions {
  /** Project URL, e.g. https://abcd.supabase.co */
  url: string;
  /** Supabase API key (anon or service role). A host secret; never shipped to the browser. */
  apiKey: string;
  /** Table name. Default "pocket_memory_entries". */
  table?: string;
  /** Row namespace so one table can hold many users. Default "default". */
  owner?: string;
  /** Postgres schema. Default "public". */
  schema?: string;
  /** Injectable fetch for tests / non-global environments. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** One persisted row. Snake_case to match a conventional Postgres schema. */
interface MemoryRow {
  id: string;
  owner: string;
  layer: MemoryEntry["layer"];
  content: string;
  agent_id: string;
  task_id: string | null;
  verified: boolean;
  source_refs: string[];
  created_at: string;
}

const SELECT = "id,layer,content,agent_id,task_id,verified,source_refs,created_at";

export class SupabaseMemoryStore implements MemoryStore {
  private readonly base: string;
  private readonly table: string;
  private readonly owner: string;
  private readonly schema: string;
  private readonly apiKey: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: SupabaseMemoryStoreOptions) {
    if (!options?.url?.trim()) throw new SupabaseMemoryStoreError("Supabase url is required");
    if (!options.apiKey?.trim()) throw new SupabaseMemoryStoreError("Supabase apiKey is required");
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new SupabaseMemoryStoreError("No fetch implementation available");
    this.base = options.url.replace(/\/+$/, "") + "/rest/v1";
    this.table = options.table?.trim() || "pocket_memory_entries";
    this.owner = options.owner?.trim() || "default";
    this.schema = options.schema?.trim() || "public";
    this.apiKey = options.apiKey;
    this.fetchImpl = fetchImpl;
  }

  /**
   * Loads the complete snapshot for this owner, paginating until every row is
   * fetched. Completeness is a safety requirement, not an optimization: `save()`
   * prunes rows not present in the loaded set, so an under-read (a short page or
   * an empty body) would silently delete real data. `parse` rejects an empty load
   * body, and any fetch/read error propagates, so a failed load fails closed
   * (MemoryManager.init throws) rather than returning a partial snapshot.
   */
  async load(): Promise<MemoryEntry[]> {
    const PAGE = 1000; // PostgREST's default max rows per response
    const entries: MemoryEntry[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const url = `${this.base}/${this.table}?owner=eq.${enc(this.owner)}&order=created_at.asc,id.asc&select=${SELECT}&limit=${PAGE}&offset=${offset}`;
      const res = await this.fetchImpl(url, { method: "GET", headers: this.headers("read") });
      const rows = (await this.parse(res, "load")) as MemoryRow[];
      for (const row of rows) entries.push(rowToEntry(row));
      if (rows.length < PAGE) break;
    }
    return entries;
  }

  /**
   * Mirrors the whole-array semantics of the file store: upsert every current
   * entry, then delete this owner's rows that are no longer present. Upsert runs
   * first so a later failure never drops still-current data.
   */
  async save(entries: MemoryEntry[]): Promise<void> {
    if (entries.length > 0) {
      const rows = entries.map(entry => entryToRow(entry, this.owner));
      const res = await this.fetchImpl(`${this.base}/${this.table}`, {
        method: "POST",
        headers: { ...this.headers("write"), Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows)
      });
      await this.parse(res, "save (upsert)");
    }

    const ids = entries.map(e => e.id);
    const staleFilter = ids.length
      ? `&id=not.in.(${ids.map(enc).join(",")})`
      : "";
    const res = await this.fetchImpl(`${this.base}/${this.table}?owner=eq.${enc(this.owner)}${staleFilter}`, {
      method: "DELETE",
      headers: { ...this.headers("write"), Prefer: "return=minimal" }
    });
    await this.parse(res, "save (prune)");
  }

  private headers(kind: "read" | "write"): Record<string, string> {
    const h: Record<string, string> = {
      apikey: this.apiKey,
      Authorization: `Bearer ${this.apiKey}`
    };
    if (this.schema !== "public") {
      h[kind === "read" ? "Accept-Profile" : "Content-Profile"] = this.schema;
    }
    if (kind === "write") h["Content-Type"] = "application/json";
    return h;
  }

  private async parse(res: Response, op: string): Promise<unknown> {
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new SupabaseMemoryStoreError(`Supabase ${op} failed: ${res.status} ${body.slice(0, 300)}`, res.status);
    }
    // Let a body-read failure propagate: a load that cannot be read must not be
    // mistaken for an empty snapshot (which would prune every persisted row).
    const text = await res.text();
    if (!text) {
      if (op.startsWith("load")) {
        throw new SupabaseMemoryStoreError("Supabase load returned an empty response body", res.status);
      }
      return [];
    }
    try { return JSON.parse(text); } catch { throw new SupabaseMemoryStoreError(`Supabase ${op} returned non-JSON`, res.status); }
  }
}

function rowToEntry(row: MemoryRow): MemoryEntry {
  return {
    id: row.id,
    layer: row.layer,
    content: row.content,
    provenance: {
      agentId: row.agent_id,
      taskId: row.task_id ?? undefined,
      verified: row.verified === true,
      sourceRefs: Array.isArray(row.source_refs) ? [...row.source_refs] : []
    },
    createdAt: row.created_at
  };
}

function entryToRow(entry: MemoryEntry, owner: string): MemoryRow {
  return {
    id: entry.id,
    owner,
    layer: entry.layer,
    content: entry.content,
    agent_id: entry.provenance.agentId,
    task_id: entry.provenance.taskId ?? null,
    verified: entry.provenance.verified === true,
    source_refs: [...entry.provenance.sourceRefs],
    created_at: entry.createdAt
  };
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Builds a store from host environment variables, or returns `undefined` when
 * Supabase is not configured — so the app stays offline-first by default.
 *   POCKET_SUPABASE_URL, POCKET_SUPABASE_KEY, [POCKET_SUPABASE_TABLE], [POCKET_SUPABASE_OWNER]
 */
export function createSupabaseMemoryStoreFromEnv(
  env: Record<string, string | undefined> = process.env
): SupabaseMemoryStore | undefined {
  const url = env.POCKET_SUPABASE_URL?.trim();
  const apiKey = env.POCKET_SUPABASE_KEY?.trim();
  if (!url || !apiKey) return undefined;
  return new SupabaseMemoryStore({
    url,
    apiKey,
    table: env.POCKET_SUPABASE_TABLE?.trim() || undefined,
    owner: env.POCKET_SUPABASE_OWNER?.trim() || undefined
  });
}
