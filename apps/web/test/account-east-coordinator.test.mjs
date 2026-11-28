import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { TaskLifecycleCoordinator } from "../../../packages/intelligence/autonomy/TaskLifecycleCoordinator.ts";
import { accountEastLifecycleStore, installAccountEastLifecycleTable, replayAccountEastEvents } from "../recovery/account-east-lifecycle.mjs";

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const result = fn(); db.exec("COMMIT"); return result; }
  catch (e) { db.exec("ROLLBACK"); throw e; }
}
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pocket-east-coordinator-"));
  const db = new DatabaseSync(path.join(dir, "recovery.sqlite3"));
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE accounts (name TEXT PRIMARY KEY) STRICT;");
  db.prepare("INSERT INTO accounts(name) VALUES(?)").run("owner");
  installAccountEastLifecycleTable(db);
  t.after(() => { db.close(); rmSync(dir, { recursive:true, force:true }); });
  return accountEastLifecycleStore(db, "owner", transaction);
}

test("existing East lifecycle uses durable account-scoped SQLite for attempt, cancellation intent and exact cursor replay", async t => {
  const store = fixture(t);
  const first = new TaskLifecycleCoordinator({ store, workerId:"host-1" });
  await first.init();
  await first.createTask({id:"owned-1",objective:"Review a benign source",steps:[{id:"review",description:"Review the source"}], maxConcurrentSteps:1});
  const claim = await first.claimNextStep("owned-1");
  assert.ok(claim?.attemptId);
  assert.equal(claim.ownerId,"host-1");
  const second = new TaskLifecycleCoordinator({store,workerId:"host-2"});
  await second.init();
  const prior = second.getTask("owned-1");
  assert.equal(prior.steps[0].currentAttempt.id,claim.attemptId);
  assert.equal(prior.status,"running");
  const cancelled = await second.cancelTask("owned-1");
  assert.equal(cancelled.status,"running", "intent does not confirm provider drain");
  assert.ok(cancelled.events.some(e=>e.type==="task.cancel_requested"));
  await assert.rejects(first.completeStep({taskId:"owned-1",stepId:"review",attemptId:claim.attemptId,result:"Not authorized"}),
    e=>e.code==="store_conflict" || e.code==="cancellation_requested");
  await first.reload();
  assert.equal(first.getTask("owned-1").steps[0].currentAttempt.id,claim.attemptId);
  // A host would call its provider drain before settlement. This test supplies
  // only the state transition; it is not a real provider-cancellation test.
  const settled = await first.settleCancelledStep({taskId:"owned-1",stepId:"review",attemptId:claim.attemptId});
  assert.equal(settled.status,"cancelled");
  assert.equal(settled.steps[0].attemptIds.length,1);
  const events = replayAccountEastEvents(store,"owned-1",0);
  assert.ok(events.events.some(e=>e.type==="task.cancelled"));
  assert.ok(events.events.every((e,i)=>e.sequence===i+1));
  assert.equal(events.authorized,false);
  const restarted = new TaskLifecycleCoordinator({store,workerId:"host-restart"});
  await restarted.init();
  assert.equal(restarted.getTask("owned-1").status,"cancelled");
  assert.equal(await restarted.claimNextStep("owned-1"),null,"cancelled tasks are not automatically replayed");
});
