// Interprets the existing local lab's SSE results. This client does not grant
// authority, create an East task, or treat model output as verified evidence.
const MAX_BYTES = 1024 * 1024;
const MAX_EVENTS = 256;
const MAX_BUFFER = 256 * 1024;
const STAGES = new Set(["independent", "cross-review", "challenge", "revision", "verification", "synthesis"]);

function validText(value, limit) {
  return typeof value === "string" && value.length <= limit;
}
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function invalid(message) { throw Error("Invalid agent-team stream: " + message); }

// Scope a chat-initiated Core team run to the model endpoint on this app host.
// This is not proof the model lives on the user's phone or that the host is trusted.
export function assertCoreTeamHealth(health) {
  if (!record(health) || health.ready !== true || health.loopback !== true) {
    throw Error("Core team requires a healthy loopback model endpoint on the app host. No team objective was sent.");
  }
  return true;
}

function decodeBlock(block) {
  const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
  if (!data) return null;
  let event;
  try { event = JSON.parse(data); } catch { return invalid("event is not JSON"); }
  if (!record(event)) return invalid("event must be an object");
  if (event.type === "stage") {
    if (!STAGES.has(event.stage)) return invalid("unknown stage");
  } else if (event.type === "message") {
    if (!record(event.message) || !validText(event.message.messageId, 128) ||
        !validText(event.message.role, 128) || !STAGES.has(event.message.stage)) return invalid("malformed agent message");
  } else if (event.type === "error") {
    if (!validText(event.code, 120) || !validText(event.message, 2048)) return invalid("malformed error");
  } else if (event.type === "done") {
    const result = event.result;
    if (!record(result) || result.authorized !== false || result.memoryVerified !== false ||
        !Array.isArray(result.messages) || result.messages.length > 128 ||
        !(result.synthesis === null || validText(result.synthesis, 64000)) ||
        !validText(result.disclaimer, 2000) ||
        (result.error !== undefined && (!record(result.error) || !validText(result.error.message, 2048)))) {
      return invalid("untrusted or malformed final result");
    }
  } else return invalid("unknown event type");
  return event;
}

export async function readLabEvents(body, { onEvent = () => {}, signal } = {}) {
  if (!body || typeof body.getReader !== "function") invalid("stream is unavailable");
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = "", received = 0, events = 0, finished = null;
  const messages = new Set();
  function process(block) {
    const event = decodeBlock(block);
    if (!event) return;
    if (finished !== null) invalid("events appeared after completion");
    if (++events > MAX_EVENTS) invalid("too many events");
    if (event.type === "message") {
      if (messages.has(event.message.messageId)) invalid("duplicate agent message");
      messages.add(event.message.messageId);
    }
    if (event.type === "done") finished = event.result;
    onEvent(event);
  }
  let consumed = false;
  try {
    while (true) {
      if (signal?.aborted) throw Object.assign(Error("Waiting for the team was stopped."), { name: "AbortError" });
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!(chunk.value instanceof Uint8Array)) invalid("unexpected stream chunk");
      received += chunk.value.byteLength;
      if (received > MAX_BYTES) invalid("stream is too large");
      buffer = (buffer + decoder.decode(chunk.value, { stream: true })).replace(/\r\n/g, "\n");
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        process(buffer.slice(0, end)); buffer = buffer.slice(end + 2);
      }
      if (buffer.length > MAX_BUFFER) invalid("event is too large");
    }
    buffer = (buffer + decoder.decode()).replace(/\r\n/g, "\n");
    if (buffer.trim()) process(buffer);
    if (finished === null) invalid("missing final result; execution state is unknown");
    consumed = true;
    return finished;
  } finally {
    // A rejected or aborted stream must not remain active after the UI gives up.
    if (!consumed) {
      try { await reader.cancel("Chat consumer stopped reading agent events"); } catch { /* cancelled connections reject */ }
    }
    reader.releaseLock();
  }
}

// A stream can end cleanly while producing no usable synthesis. That is not a completed answer.
export function labCompletionStatus(result) {
  return result && !result.error && typeof result.synthesis === "string" && result.synthesis.trim()
    ? "complete" : "failed";
}

export function teamReply(result, requestId) {
  if (!record(result) || result.authorized !== false || result.memoryVerified !== false) invalid("result cannot authorize work");
  const synthesis = result.synthesis?.trim() || "The core team did not produce a final synthesis.";
  const output = synthesis.slice(0, 8000) + (synthesis.length > 8000 ? "\n[Long synthesis truncated in chat; use reviewed evidence before acting.]" : "");
  const status = result.error ? "\n\nRun error: " + result.error.message.slice(0, 1000) : "";
  const refs = [...new Set(result.messages.flatMap(message => Array.isArray(message.evidenceRefs)
    ? message.evidenceRefs.filter(ref => typeof ref === "string" && ref.length <= 120) : []))].slice(0, 8);
  const evidence = refs.length
    ? "\n\nModel-provided references (unverified): " + refs.join("; ")
    : "\n\nNo independently verified evidence was supplied.";
  return output + status + evidence + "\n\nCore team messages: " + result.messages.length +
    "\nBrowser request: " + requestId +
    "\nExecution permission: not granted. Long-term memory: unverified." +
    "\n" + result.disclaimer.slice(0, 1500);
}
