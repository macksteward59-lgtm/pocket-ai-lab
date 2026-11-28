// Account-scoped SQLite persistence for the existing TaskLifecycleCoordinator.
// This is a durable snapshot store, not a task runner, authorization receipt,
// model identity proof, or evidence signature. Only the authenticated local
// recovery service may select an account owner.
import { createHash } from "node:crypto";

const MAX_TASKS = 128;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_REPLAY = 100;
const VALID_OWNER = /^[a-z\d][a-z\d._-]{0,47}$/;

function fail(code, message, status = 409) {
  throw Object.assign(new Error(message), { code, status });
}

function snapshotText(input) {
  if (!Array.isArray(input) || input.length > MAX_TASKS) fail("invalid_snapshot", "Expected at most 128 task lifecycle records.", 400);
  let body;
  try { body = JSON.stringify(input); }
  catch { fail("invalid_snapshot", "Task lifecycle snapshot is not serializable.", 400); }
  if (typeof body !== "string" || Buffer.byteLength(body) > MAX_SNAPSHOT_BYTES) {
    fail("snapshot_too_large", "Task lifecycle snapshot exceeds the four-megabyte limit.", 413);
  }
  return body;
}

function digest(body) { return createHash("sha256").update(body, "utf8").digest("hex"); }

export function installAccountEastLifecycleTable(db) {
  // The accounts table must already exist; a snapshot has no separate identity.
  db.exec(`CREATE TABLE IF NOT EXISTS account_east_lifecycle (
    owner TEXT PRIMARY KEY REFERENCES accounts(name) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision > 0),
    snapshot TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT;`);
}

function checkOwner(owner) {
  if (typeof owner !== "string" || !VALID_OWNER.test(owner)) fail("invalid_owner", "A resolved account owner is required.", 401);
}

function savedBody(db, owner) {
  const row = db.prepare("SELECT snapshot,digest FROM account_east_lifecycle WHERE owner=?").get(owner);
  if (!row) return "[]";
  if (Buffer.byteLength(row.snapshot) > MAX_SNAPSHOT_BYTES || digest(row.snapshot) !== row.digest) {
    fail("corrupt_store", "The saved task lifecycle digest does not match its content. Data was preserved.");
  }
  try { snapshotText(JSON.parse(row.snapshot)); }
  catch { fail("corrupt_store", "The saved task lifecycle is unreadable. Data was preserved."); }
  return row.snapshot;
}

// Each save is an entire per-account compare-and-swap. A second writer must
// reload from the authoritative database and reconcile intent before retrying.
export function accountEastLifecycleStore(db, owner, transact) {
  checkOwner(owner);
  if (!db || typeof db.prepare !== "function" || typeof transact !== "function") {
    fail("invalid_store", "A private SQLite connection and transaction function are required.", 503);
  }
  return {
    load() { return JSON.parse(savedBody(db, owner)); },
    save(records, expected) {
      const next = snapshotText(records), prior = snapshotText(expected);
      return transact(db, () => {
        const current = savedBody(db, owner);
        if (current !== prior) fail("store_conflict", "Another writer advanced the account task snapshot. Reload before retrying.");
        if (current === next) return;
        const exists = db.prepare("SELECT revision FROM account_east_lifecycle WHERE owner=?").get(owner);
        if (exists) {
          db.prepare("UPDATE account_east_lifecycle SET snapshot=?, digest=?, revision=revision+1 WHERE owner=?")
            .run(next, digest(next), owner);
        } else {
          db.prepare("INSERT INTO account_east_lifecycle(owner,revision,snapshot,digest) VALUES(?,1,?,?)")
            .run(owner, next, digest(next));
        }
      });
    }
  };
}

// Read-only cursor projection of the lifecycle kernel's own append-only events.
// The browser cannot inject events or claim authority via this API.
export function replayAccountEastEvents(store, taskId, after = 0) {
  if (typeof taskId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/.test(taskId)) {
    fail("invalid_task", "A valid task identifier is required.", 400);
  }
  if (!Number.isSafeInteger(after) || after < 0) fail("invalid_cursor", "A non-negative event cursor is required.", 400);
  const task = store.load().find(record => record && record.id === taskId);
  if (!task) fail("unknown_task", "Task was not found in this account.", 404);
  if (!Array.isArray(task.events) || task.events.some((event, index) =>
    !event || !Number.isSafeInteger(event.sequence) || event.sequence !== index + 1 ||
    event.eventId !== `${task.id}:${event.sequence}` || typeof event.type !== "string")) {
    fail("corrupt_store", "Task events could not be read. Data was preserved.");
  }
  const events = task.events.filter(event => event.sequence > after).slice(0, MAX_REPLAY);
  const nextCursor = events.length ? events.at(-1).sequence : after;
  return { taskId, status: task.status, events, nextCursor,
    hasMore: task.events.some(event => event.sequence > nextCursor), authorized: false };
}
