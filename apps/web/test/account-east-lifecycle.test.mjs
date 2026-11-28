import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  installAccountEastLifecycleTable, accountEastLifecycleStore, replayAccountEastEvents
} from "../recovery/account-east-lifecycle.mjs";

function tx(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = action(); db.exec("COMMIT"); return result; }
  catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}
function fixture(t) {
  const directory = mkdtempSync(path.join(tmpdir(), "pocket-east-ledger-"));
  const file = path.join(directory, "test.sqlite3");
  const open = () => {
    const db = new DatabaseSync(file);
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000;");
    return db;
  };
  const a = open();
  a.exec("CREATE TABLE accounts(name TEXT PRIMARY KEY) STRICT");
  a.prepare("INSERT INTO accounts(name) VALUES(?)").run("alice");
  a.prepare("INSERT INTO accounts(name) VALUES(?)").run("bob");
  installAccountEastLifecycleTable(a);
  const b = open();
  t.after(() => { a.close(); b.close(); rmSync(directory, { recursive: true, force: true }); });
  const store = (db, owner) => accountEastLifecycleStore(db, owner, tx);
  return { a, b, store };
}
const task = (id, objective = "Review source") => ({
  id, objective, status: "ready", createdAt: "2026-11-28T00:00:00.000Z", events: [
    { sequence:1, eventId: id + ":1", type: "task.created", occurredAt: "2026-11-28T00:00:00.000Z" }
  ]
});

test("account-scoped snapshot roundtrips with immutable reader copies and no same-owner replay", t => {
  const { a, store } = fixture(t);
  const s = store(a, "alice");
  assert.deepEqual(s.load(), []);
  const values = [task("east-1")];
  s.save(values, []);
  values[0].objective = "Changed after save";
  assert.equal(s.load()[0].objective, "Review source");
  const prior = s.load();
  s.save(prior, prior); // no-op does not create another revision
  assert.equal(a.prepare("SELECT revision FROM account_east_lifecycle WHERE owner=?").get("alice").revision, 1);
  assert.deepEqual(replayAccountEastEvents(s, "east-1", 0).events.map(e => e.sequence), [1]);
  assert.deepEqual(replayAccountEastEvents(s, "east-1", 1).events, []);
});

test("two SQLite connections enforce atomic compare-and-swap without discarding a committed task", t => {
  const { a, b, store } = fixture(t);
  const left = store(a, "alice"), right = store(b, "alice");
  const oldL = left.load(), oldR = right.load();
  left.save([task("first")], oldL);
  assert.throws(() => right.save([task("second")], oldR), { code: "store_conflict" });
  assert.equal(right.load().length, 1);
  const latest = right.load();
  right.save([...latest, task("second")], latest);
  assert.deepEqual(left.load().map(t => t.id), ["first", "second"]);
});

test("account names isolate snapshots even when the same task identifier is reused", t => {
  const { a, store } = fixture(t);
  const alice = store(a, "alice"), bob = store(a, "bob");
  alice.save([task("task-1", "private research")], []);
  bob.save([task("task-1", "independent experiment")], []);
  assert.equal(alice.load()[0].objective, "private research");
  assert.equal(bob.load()[0].objective, "independent experiment");
  assert.throws(() => replayAccountEastEvents(bob, "alice-only"), { status:404 });
  assert.throws(() => store(a, "missing account").load(), { status:401 });
  assert.throws(() => store(a, "ghost").save([task("x")], [])); // FK denies unregistered owner
});

test("tampered snapshots fail closed, and stale writers cannot overwrite corruption", t => {
  const { a, store } = fixture(t);
  const s = store(a, "alice");
  s.save([task("t")], []);
  a.prepare("UPDATE account_east_lifecycle SET snapshot=? WHERE owner=?").run('[{"id":"forged"}]', "alice");
  assert.throws(() => s.load(), {code:"corrupt_store"});
  assert.throws(() => s.save([task("changed")], []), {code:"corrupt_store"});
  assert.match(a.prepare("SELECT snapshot FROM account_east_lifecycle WHERE owner=?").get("alice").snapshot, /forged/);
});

test("replay supports bounded monotonic cursors without claiming authorization", t => {
  const { a, store } = fixture(t);
  const s = store(a, "alice"), aTask = task("task-1");
  aTask.events = Array.from({length:215}, (_,i)=>({sequence:i+1,type:"step.completed",eventId:`task-1:${i+1}`,occurredAt:"2026-11-28T00:00:00.000Z"}));
  s.save([aTask], []);
  const page1 = replayAccountEastEvents(s, "task-1", 0);
  assert.equal(page1.events.length, 100);
  assert.equal(page1.nextCursor, 100);
  assert.equal(page1.hasMore, true);
  const page2 = replayAccountEastEvents(s, "task-1", 100);
  assert.equal(page2.nextCursor, 200);
  const page3 = replayAccountEastEvents(s, "task-1", 200);
  assert.equal(page3.events.length, 15);
  assert.equal(page3.hasMore, false);
  assert.equal(page3.authorized, false);
  for (const cursor of [-1,1.5,"0",Number.MAX_SAFE_INTEGER+1]) {
    assert.throws(() => replayAccountEastEvents(s,"task-1",cursor),{code:"invalid_cursor"});
  }
});

test("invalid and oversized snapshots are rejected before any database mutation", t => {
  const { a, store } = fixture(t);
  const s = store(a, "alice");
  for (const bad of ["not-array", Array(129).fill(task("x")), [{oops:"a".repeat(4*1024*1024+1)}]]) {
    assert.throws(() => s.save(bad, []));
  }
  assert.equal(s.load().length, 0);
  assert.equal(a.prepare("SELECT count(*) AS n FROM account_east_lifecycle WHERE owner=?").get("alice").n, 0);
});

test("failed transaction rolls back its entire account snapshot before a new coordinator can read it", t => {
  const { a, store } = fixture(t);
  const s = store(a,"alice");
  s.save([task("stable")], []);
  const previous = s.load();
  const faultyStore = accountEastLifecycleStore(a,"alice",(db,fn)=>{
    db.exec("BEGIN IMMEDIATE");
    try { fn(); throw Error("simulated process interruption before commit"); }
    finally { db.exec("ROLLBACK"); }
  });
  assert.throws(()=>faultyStore.save([...previous,task("uncommitted")],previous),/simulated process interruption/);
  assert.deepEqual(s.load().map(t=>t.id),["stable"]);
  assert.equal(a.prepare("SELECT revision FROM account_east_lifecycle WHERE owner=?").get("alice").revision,1);
});

test("persisted task snapshots are available through another independent SQLite connection",t=>{
  const {a,b,store}=fixture(t);
  const owner=store(a,"alice"), restarted=store(b,"alice");
  owner.save([task("persisted-1")],[]);
  assert.deepEqual(restarted.load(),owner.load());
  const after=restarted.load();
  restarted.save([...after,task("persisted-2")],after);
  assert.deepEqual(owner.load().map(task=>task.id),["persisted-1","persisted-2"]);
});
