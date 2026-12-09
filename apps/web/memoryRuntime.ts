import path from "node:path";
import { MemoryManager } from "../../packages/intelligence/memory/MemoryManager";
import { FileMemoryStore } from "../../packages/intelligence/memory/FileMemoryStore";
import { createSupabaseMemoryStoreFromEnv } from "../../packages/intelligence/memory/SupabaseMemoryStore";

const memoryManagerPromises = new Map<string, Promise<MemoryManager>>();

/**
 * One shared manager per durable backend for all web routes and Director tasks.
 * Offline-first by default (a local checksummed file). If the host sets
 * POCKET_SUPABASE_URL and POCKET_SUPABASE_KEY, memory is backed by Supabase
 * instead — an explicit, opt-in cloud adapter; nothing is sent to Supabase
 * otherwise, and the browser never sees the key.
 */
export async function openMemoryManager(env: NodeJS.ProcessEnv = process.env): Promise<MemoryManager> {
  const supabase = createSupabaseMemoryStoreFromEnv(env);
  const directory = path.resolve(env.POCKET_MEMORY_DIR || path.join(
    env.HOME || env.USERPROFILE || ".",
    ".pocket-ai-lab"
  ));
  const key = supabase
    ? `supabase:${env.POCKET_SUPABASE_URL}:${env.POCKET_SUPABASE_OWNER || "default"}:${env.POCKET_SUPABASE_TABLE || "pocket_memory_entries"}`
    : `file:${directory}`;
  if (!memoryManagerPromises.has(key)) {
    const pending = (async () => {
      const store = supabase ?? await FileMemoryStore.open(directory);
      const manager = new MemoryManager(store);
      await manager.init();
      return manager;
    })();
    memoryManagerPromises.set(key, pending);
  }
  try {
    return await memoryManagerPromises.get(key)!;
  } catch (error) {
    memoryManagerPromises.delete(key);
    throw error;
  }
}
