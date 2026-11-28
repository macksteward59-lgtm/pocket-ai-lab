import test from "node:test";
import assert from "node:assert/strict";
import { readLabEvents, teamReply, assertCoreTeamHealth, labCompletionStatus } from "../workspace/team-stream.js";

const result = { objective: "Review", messages: [{messageId: "m1", role: "Researcher", stage: "independent"}],
  synthesis: "A bounded recommendation", authorized: false, memoryVerified: false,
  disclaimer: "Untrusted model proposals; not authorization." };
function stream(chunks) { return new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); } }); }
function events(values) { return values.map(e => "data: " + JSON.stringify(e) + "\n\n").join(""); }
const stage = { type: "stage", stage: "independent" };
const message = { type: "message", message: result.messages[0] };
const done = { type: "done", result };

test("chunked events preserve stage/message sequence and a single untrusted final result", async () => {
  const raw = events([stage, message, done]);
  const seen = [];
  const actual = await readLabEvents(stream([raw.slice(0, 9), raw.slice(9, 42), raw.slice(42)]), {onEvent:e => seen.push(e.type)});
  assert.equal(actual.synthesis, "A bounded recommendation");
  assert.deepEqual(seen, ["stage", "message", "done"]);
  const text = teamReply(actual, "browser-123");
  assert.match(text, /A bounded recommendation/);
  assert.match(text, /Execution permission: not granted/);
  assert.match(text, /Browser request: browser-123/);
});

test("CRLF framing split between chunks works", async () => {
  const raw = events([stage, done]).replace(/\n/g, "\r\n");
  const seen = [];
  const r = await readLabEvents(stream([raw.slice(0, 26), raw.slice(26)]), {onEvent:e=>seen.push(e.type)});
  assert.deepEqual(seen, ["stage", "done"]); assert.equal(r.authorized, false);
});

test("truncated and malformed streams fail closed", async () => {
  await assert.rejects(readLabEvents(stream([events([stage])])), /missing final/);
  await assert.rejects(readLabEvents(stream(["data: not-json\n\n"])), /not JSON/);
  await assert.rejects(readLabEvents(stream([events([{ type: "wrong" }])])), /unknown event/);
});

test("rejects authority escalation and replays", async () => {
  await assert.rejects(readLabEvents(stream([events([{ type: "done", result: {...result, authorized:true}}])])), /untrusted/);
  await assert.rejects(readLabEvents(stream([events([done, done])])), /after completion/);
  await assert.rejects(readLabEvents(stream([events([message, message, done])])), /duplicate agent message/);
});

test("bounds input and never turns an error into a verified answer", async () => {
  await assert.rejects(readLabEvents(stream(["x".repeat(1024*1024+1)])), /too large/);
  const error = {...result, synthesis:null, error:{code:"cancelled", message:"Cancelled"}};
  const r = await readLabEvents(stream([events([{type:"error",code:"cancelled",message:"Cancelled"},{type:"done",result:error}])]));
  assert.match(teamReply(r, "r1"), /Run error: Cancelled/);
  assert.match(teamReply(r, "r1"), /Long-term memory: unverified/);
});

test("an interrupted reader does not invent completion or authorization", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(readLabEvents(stream([events([done])]), { signal: controller.signal }),
    error => error?.name === "AbortError");
});

test("long synthesis is bounded before it enters future chat context", () => {
  const long = { ...result, synthesis: "a".repeat(50000) };
  const reply = teamReply(long, "r2");
  assert.ok(reply.length < 12000);
  assert.match(reply, /Long synthesis truncated/);
});


test("team provider health gates objective dispatch before any work is sent", () => {
  assert.equal(assertCoreTeamHealth({ready:true,loopback:true,api:"openai-chat"}), true);
  for (const value of [null, {}, {ready:true,loopback:false}, {ready:false,loopback:true},
    {ready:"true",loopback:true}, {ready:true,loopback:"true"}]) {
    assert.throws(() => assertCoreTeamHealth(value), /loopback model endpoint/);
  }
});

test("rejecting malformed stream cancels an open reader rather than leaving it running", async () => {
  let cancelCount = 0;
  const raw = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("data: not-json\n\n")); },
    cancel() { cancelCount++; }
  });
  await assert.rejects(readLabEvents(raw), /not JSON/);
  assert.equal(cancelCount, 1);
});

test("refuses events after final completion and empty stage spoofing", async () => {
  await assert.rejects(readLabEvents(stream([events([done, stage])])), /after completion/);
  await assert.rejects(readLabEvents(stream([events([{type:"stage",stage:"approved"}])])), /unknown stage/);
});

test("does not silently accept altered final attribution or unverified status", async () => {
  for (const modified of [{...result,memoryVerified:true}, {...result,authorized:"false"},
     {...result,messages:"not-array"}, {...result,disclaimer:null}, {...result,synthesis:3}]) {
    await assert.rejects(readLabEvents(stream([events([{type:"done",result:modified}])])), /untrusted or malformed/);
  }
});

test("browser fetch over a real local HTTP SSE server preserves one authoritative completion", async t => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const server = createServer((req,res) => {
    assert.equal(req.url,"/api/agent-tasks");
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    const content = events([stage,message,done]);
    res.write(content.slice(0,11)); res.end(content.slice(11));
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(() => server.closeAllConnections() || server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/agent-tasks`, {method:"POST"});
  assert.equal(response.status,200);
  const received=[];
  const final=await readLabEvents(response.body,{onEvent:e => received.push(e.type)});
  assert.deepEqual(received,["stage","message","done"]);
  assert.equal(final.authorized,false);
});


test("model-provided evidence references remain clearly unverified and bounded", () => {
  const reply = teamReply({ ...result, messages: [{ messageId:"m1", role:"Researcher", stage:"independent",
    evidenceRefs:["source:paper-01", "source:paper-01", "extra-research-lead"] }] }, "r3");
  assert.match(reply, /Model-provided references \(unverified\)/);
  assert.equal(reply.split("source:paper-01").length, 2);
  assert.match(reply, /extra-research-lead/);
  const longRef = "a".repeat(130);
  const blocked = teamReply({ ...result, messages:[{evidenceRefs:[longRef]}]}, "r4");
  assert.doesNotMatch(blocked, /a{130}/);
});

test("SSE callback failure cancels the stream and is never counted as final acceptance", async () => {
  let cancelled = false;
  const s = new ReadableStream({
    start(c){c.enqueue(new TextEncoder().encode(events([stage])));},
    cancel(){cancelled = true;}
  });
  await assert.rejects(readLabEvents(s,{onEvent:()=>{throw Error("ui consumer unavailable")}}),/ui consumer unavailable/);
  assert.equal(cancelled,true);
});


test("a clean final event with no usable synthesis is not a completed answer", () => {
  assert.equal(labCompletionStatus(result), "complete");
  assert.equal(labCompletionStatus({ ...result, synthesis: "" }), "failed");
  assert.equal(labCompletionStatus({ ...result, synthesis: null }), "failed");
  assert.equal(labCompletionStatus({ ...result, synthesis: "ok", error: { message: "stage failed" } }), "failed");
});
