import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TaskLifecycleCoordinator } from "../../../packages/intelligence/autonomy/TaskLifecycleCoordinator.ts";
import { createServer } from "../server.mjs";
import { openRecoveryStore } from "../recovery/store.mjs";

test("recovery-session access isolates East task snapshots, cursors and cancellation intent across accounts", async t => {
  const previous = process.env.POCKET_RECOVERY_DIR;
  const directory = mkdtempSync(path.join(tmpdir(),"pocket-account-east-http-"));
  process.env.POCKET_RECOVERY_DIR = directory;
  const app = createServer();
  let backing;
  t.after(async () => {
    backing?.close();
    await new Promise(resolve=>app.close(resolve));
    if (previous===undefined) delete process.env.POCKET_RECOVERY_DIR;
    else process.env.POCKET_RECOVERY_DIR=previous;
    rmSync(directory,{recursive:true,force:true});
  });
  app.listen(0,"127.0.0.1"); await once(app,"listening");
  const url="http://127.0.0.1:"+app.address().port;
  const post=(payload,cookie,origin)=>fetch(url+"/api/recovery",{
    method:"POST",headers:{"content-type":"application/json", ...(cookie?{Cookie:cookie}:{}), ...(origin?{Origin:origin}:{})},
    body:JSON.stringify(payload)
  });
  const register=async username=>{
    const response=await post({action:"register",username,password:"session-"+randomUUID()});
    assert.equal(response.status,200);
    return response.headers.get("set-cookie").split(";")[0];
  };
  const alice=await register("alice");
  const bob=await register("bob");
  backing=openRecoveryStore(directory);
  const coordinator=new TaskLifecycleCoordinator({store:backing.lifecycleStore("alice")});
  await coordinator.init();
  await coordinator.createTask({id:"east-visible",objective:"Review one synthetic note",steps:[{id:"read",description:"Read the note"}]});
  assert.equal((await post({action:"lifecycleList"})).status,401);
  assert.equal((await post({action:"lifecycleList"},alice,"https://elsewhere.example")).status,403);
  const alist=await post({action:"lifecycleList",expectedOwner:"alice"},alice);
  assert.equal(alist.status,200);
  const aData=await alist.json();
  assert.deepEqual(aData.tasks.map(t=>t.id),["east-visible"]);
  assert.equal(aData.tasks[0].authorized,false);
  assert.deepEqual((await (await post({action:"lifecycleList"},bob)).json()).tasks,[]);
  assert.equal((await post({action:"lifecycleGet",id:"east-visible"},bob)).status,404);
  assert.equal((await post({action:"lifecycleEvents",id:"east-visible"},bob)).status,404);
  assert.equal((await post({action:"lifecycleCancel",id:"east-visible"},bob)).status,404);
  const eventResponse=await post({action:"lifecycleEvents",id:"east-visible",after:0},alice);
  assert.equal(eventResponse.status,200);
  const events=await eventResponse.json();
  assert.deepEqual(events.events.map(e=>e.type),["task.created"]);
  const cancelled=await post({action:"lifecycleCancel",id:"east-visible"},alice);
  assert.equal(cancelled.status,200);
  const c=await cancelled.json();
  assert.equal(c.status,"cancelled");
  assert.equal(c.providerCancellationConfirmed,false,"state-only cancellation does not attest external drain");
  assert.equal((await (await post({action:"lifecycleCancel",id:"east-visible"},alice)).json()).status,"cancelled");
  const after=await post({action:"lifecycleEvents",id:"east-visible",after:events.nextCursor},alice);
  assert.equal(after.status,200);
  const newEvents=(await after.json()).events.map(e=>e.type);
  assert.ok(newEvents.includes("task.cancel_requested"));
  assert.ok(newEvents.includes("task.cancelled"));
  const removed=await post({action:"logout"},alice);
  assert.equal(removed.status,200);
  assert.equal((await post({action:"lifecycleList"},alice)).status,401);
});
