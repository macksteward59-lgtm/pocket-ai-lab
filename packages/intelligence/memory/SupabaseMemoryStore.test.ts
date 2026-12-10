import { describe, expect, it } from "vitest";
import { MemoryManager, type MemoryEntry } from "./MemoryManager";
import {
  SupabaseMemoryStore, SupabaseMemoryStoreError, createSupabaseMemoryStoreFromEnv
} from "./SupabaseMemoryStore";

/** A minimal stateful fake of the Supabase PostgREST endpoints the store uses. */
function fakeSupabase() {
  const rows = new Map<string, any>();
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const ownerEq = url.searchParams.get("owner");
    const owner = ownerEq?.startsWith("eq.") ? ownerEq.slice(3) : undefined;

    if (method === "GET") {
      const list = [...rows.values()]
        .filter(r => r.owner === owner)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
      const limit = Number(url.searchParams.get("limit") ?? "1000");
      const offset = Number(url.searchParams.get("offset") ?? "0");
      return new Response(JSON.stringify(list.slice(offset, offset + limit)), { status: 200 });
    }
    if (method === "POST") {
      for (const r of JSON.parse(init.body)) rows.set(r.id, r);
      return new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      const idFilter = url.searchParams.get("id"); // "not.in.(a,b)" | null
      let keep: Set<string> | null = null;
      if (idFilter?.startsWith("not.in.(")) {
        const inner = idFilter.slice("not.in.(".length, -1);
        keep = new Set(inner ? inner.split(",") : []);
      }
      for (const [id, r] of [...rows]) {
        if (r.owner !== owner) continue;
        if (keep && keep.has(id)) continue;
        rows.delete(id);
      }
      return new Response(null, { status: 204 });
    }
    return new Response("unsupported", { status: 400 });
  }) as unknown as typeof fetch;
  return { fetchImpl, rows };
}

const opts = (fetchImpl: typeof fetch, owner = "default") => ({
  url: "https://proj.supabase.co", apiKey: "secret-key", owner, fetchImpl
});

const entry = (content: string): Omit<MemoryEntry, "id" | "createdAt"> => ({
  layer: "semantic", content,
  provenance: { agentId: "agent-1", taskId: "t1", verified: false, sourceRefs: ["s1"] }
});

describe("SupabaseMemoryStore", () => {
  it("requires url and apiKey", () => {
    expect(() => new SupabaseMemoryStore({ url: "", apiKey: "k" } as any)).toThrow(/url is required/);
    expect(() => new SupabaseMemoryStore({ url: "https://x", apiKey: "" } as any)).toThrow(/apiKey is required/);
  });

  it("round-trips entries through MemoryManager and reloads provenance unchanged", async () => {
    const { fetchImpl } = fakeSupabase();
    const store = new SupabaseMemoryStore(opts(fetchImpl));
    const mgr = new MemoryManager(store);
    await mgr.init();
    const id = await mgr.write(entry("remember this"));

    const reloaded = new MemoryManager(store);
    await reloaded.init();
    const got = reloaded.list().find(e => e.id === id)!;
    expect(got.content).toBe("remember this");
    expect(got.provenance).toEqual({ agentId: "agent-1", taskId: "t1", verified: false, sourceRefs: ["s1"] });
  });

  it("prunes rows that are no longer present (whole-array replace)", async () => {
    const { fetchImpl, rows } = fakeSupabase();
    const store = new SupabaseMemoryStore(opts(fetchImpl));
    const a: MemoryEntry = { ...entry("a"), id: "mem-a", createdAt: "2026-01-01T00:00:00.000Z" } as MemoryEntry;
    const b: MemoryEntry = { ...entry("b"), id: "mem-b", createdAt: "2026-01-01T00:00:01.000Z" } as MemoryEntry;
    await store.save([a, b]);
    expect(rows.size).toBe(2);
    await store.save([a]); // b removed
    expect([...rows.keys()]).toEqual(["mem-a"]);
    await store.save([]); // all removed
    expect(rows.size).toBe(0);
  });

  it("namespaces rows by owner", async () => {
    const { fetchImpl, rows } = fakeSupabase();
    const alice = new SupabaseMemoryStore(opts(fetchImpl, "alice"));
    const bob = new SupabaseMemoryStore(opts(fetchImpl, "bob"));
    await alice.save([{ ...entry("a-secret"), id: "mem-a", createdAt: "2026-01-01T00:00:00.000Z" } as MemoryEntry]);
    await bob.save([{ ...entry("b-secret"), id: "mem-b", createdAt: "2026-01-01T00:00:00.000Z" } as MemoryEntry]);
    expect((await alice.load()).map(e => e.content)).toEqual(["a-secret"]);
    expect((await bob.load()).map(e => e.content)).toEqual(["b-secret"]);
    expect(rows.size).toBe(2);
  });

  it("sends the api key on both headers and selects owner-scoped rows", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: any, init: any = {}) => {
      calls.push({ url: String(input), headers: init.headers ?? {} });
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    await new SupabaseMemoryStore(opts(fetchImpl, "carol")).load();
    expect(calls[0].url).toContain("owner=eq.carol");
    expect(calls[0].url).toContain("/rest/v1/pocket_memory_entries");
    expect(calls[0].headers.apikey).toBe("secret-key");
    expect(calls[0].headers.Authorization).toBe("Bearer secret-key");
  });

  it("throws SupabaseMemoryStoreError on a non-2xx response", async () => {
    const fetchImpl = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const store = new SupabaseMemoryStore(opts(fetchImpl));
    await expect(store.load()).rejects.toMatchObject({ name: "SupabaseMemoryStoreError", status: 500 });
  });

  it("fails closed on an empty load body instead of pruning everything", async () => {
    // A 200 with no body must NOT be read as an empty snapshot (which save() would
    // then use to delete every persisted row for the owner).
    const fetchImpl = (async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    const store = new SupabaseMemoryStore(opts(fetchImpl));
    await expect(store.load()).rejects.toMatchObject({ name: "SupabaseMemoryStoreError" });
  });

  it("paginates load beyond one PostgREST page (>1000 rows)", async () => {
    const { fetchImpl, rows } = fakeSupabase();
    const total = 1001;
    for (let i = 0; i < total; i++) {
      const n = String(i).padStart(5, "0");
      rows.set(`mem-${n}`, {
        id: `mem-${n}`, owner: "default", layer: "semantic", content: `c${n}`,
        agent_id: "agent-1", task_id: null, verified: false, source_refs: [],
        created_at: `2026-01-01T00:00:${n}.000Z`
      });
    }
    const loaded = await new SupabaseMemoryStore(opts(fetchImpl)).load();
    expect(loaded).toHaveLength(total); // not truncated at 1000
    expect(loaded[0].id).toBe("mem-00000");
    expect(loaded[total - 1].id).toBe("mem-01000");
  });

  it("stays offline-first: the env factory returns undefined unless configured", () => {
    expect(createSupabaseMemoryStoreFromEnv({})).toBeUndefined();
    expect(createSupabaseMemoryStoreFromEnv({ POCKET_SUPABASE_URL: "https://x.supabase.co" })).toBeUndefined();
    const store = createSupabaseMemoryStoreFromEnv({
      POCKET_SUPABASE_URL: "https://x.supabase.co", POCKET_SUPABASE_KEY: "k"
    });
    expect(store).toBeInstanceOf(SupabaseMemoryStore);
  });
});
