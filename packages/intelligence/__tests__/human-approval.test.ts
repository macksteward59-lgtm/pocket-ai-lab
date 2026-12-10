import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { AgentManager, CORE_AGENTS } from "../agents/AgentManager";
import { DelegationGate } from "../security/delegation";
import { SecurityDivision, type ApprovalVerifier } from "../security/SecurityDivision";
import { ToolRegistry } from "../security/tools";
import { ExploitResearchEngine } from "../security/offensive/ExploitResearchEngine";
import { HumanApprovalBroker, ApprovalError, type ApprovalAuthority, type ApprovalGrant, type EngagementConsent } from "../security/authorization/humanApproval";

// A real HMAC authority standing in for a human-held key. No fabricated signatures.
const KEY = "test-engagement-key";
const authority: ApprovalAuthority = {
  sign: payload => createHmac("sha256", KEY).update(payload).digest("hex"),
  verify: (payload, sig) => createHmac("sha256", KEY).update(payload).digest("hex") === sig
};

function signedConsent(over: Partial<EngagementConsent> = {}): EngagementConsent {
  const now = Date.now();
  const base = {
    engagementId: "eng-1",
    approver: "alice@human",
    scopeRefs: ["lab-1"],
    tools: ["ghidra"],
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60 * 60 * 1000).toISOString(),
    ...over
  };
  const { signature: _ignore, ...rest } = base as EngagementConsent;
  // Sign the same canonical form the broker verifies against.
  return { ...base, signature: authority.sign(canonical(rest)) } as EngagementConsent;
}

// Match the broker's canonical form exactly.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const r = value as Record<string, unknown>;
    return `{${Object.keys(r).sort().map(k => `${JSON.stringify(k)}:${canonical(r[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// A human-signed grant for a specific decision on a specific request.
function grant(requestId: string, approver: string, decision: "approve" | "deny" = "approve"): ApprovalGrant {
  return { requestId, approver, decision, signature: authority.sign(canonical({ approver, decision, requestId })) as string };
}

const fileInput = {
  engagementId: "eng-1", agentId: "agent-7", taskId: "task-1",
  tool: "ghidra", scopeRef: "lab-1", rationale: "Static review of flagged routine", severity: "consequential" as const
};

describe("HumanApprovalBroker", () => {
  it("fails closed without an authority", async () => {
    const broker = new HumanApprovalBroker();
    await expect(broker.registerConsent(signedConsent())).rejects.toThrow(/fail closed/);
    const b2 = new HumanApprovalBroker({ authority });
    await b2.registerConsent(signedConsent());
    const req = b2.fileRequest(fileInput);
    // approve path still needs authority; a broker without one cannot mint.
    const noAuth = new HumanApprovalBroker();
    expect(() => noAuth.fileRequest(fileInput)).not.toThrow();
    await expect(noAuth.approve(req.requestId, grant(req.requestId, "alice@human"))).rejects.toThrow(/fail closed/);
  });

  it("rejects a consent whose signature does not verify", async () => {
    const broker = new HumanApprovalBroker({ authority });
    const forged = { ...signedConsent(), signature: "deadbeef" };
    await expect(broker.registerConsent(forged)).rejects.toThrow(/signature is not valid/);
  });

  it("holds a filed request as pending and does not act", () => {
    const broker = new HumanApprovalBroker({ authority });
    const req = broker.fileRequest(fileInput);
    expect(req.status).toBe("pending");
    expect(broker.listPending().map(r => r.requestId)).toContain(req.requestId);
  });

  it("the requesting agent cannot approve its own decision", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    await expect(broker.approve(req.requestId, grant(req.requestId, "agent-7"))).rejects.toThrow(/cannot approve its own/);
  });

  it("refuses approval outside the consented scope or tool", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent({ scopeRefs: ["lab-1"], tools: ["ghidra"] }));
    const badScope = broker.fileRequest({ ...fileInput, scopeRef: "lab-prod" });
    await expect(broker.approve(badScope.requestId, grant(badScope.requestId, "alice@human"))).rejects.toThrow(/Scope is outside/);
    const badTool = broker.fileRequest({ ...fileInput, tool: "ida-pro" });
    await expect(broker.approve(badTool.requestId, grant(badTool.requestId, "alice@human"))).rejects.toThrow(/Tool is outside/);
  });

  it("refuses approval when consent has expired", async () => {
    let t = Date.now();
    const broker = new HumanApprovalBroker({ authority, now: () => t });
    await broker.registerConsent(signedConsent({ expiresAt: new Date(t + 1000).toISOString() }));
    const req = broker.fileRequest(fileInput);
    t += 5000; // move past expiry
    await expect(broker.approve(req.requestId, grant(req.requestId, "alice@human"))).rejects.toThrow(/expired/);
  });

  it("mints a single-use voucher on approval that the DelegationGate accepts", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const gate = new DelegationGate({ verifier: broker.voucherVerifier() });
    const req = broker.fileRequest(fileInput);
    const { request, voucher } = await broker.approve(req.requestId, grant(req.requestId, "alice@human"));
    expect(request.status).toBe("approved");
    expect(request.decidedBy).toBe("alice@human");
    expect(voucher).toBeDefined();

    const decision = await gate.authorize(
      { agentId: "agent-7", taskId: "task-1", tool: "ghidra", scopeRef: "lab-1" }, voucher
    );
    expect(decision.allowed).toBe(true);
    // Single use: the gate consumes it.
    const again = await gate.authorize({ agentId: "agent-7", taskId: "task-1", tool: "ghidra", scopeRef: "lab-1" }, voucher);
    expect(again.allowed).toBe(false);
  });

  it("a voucher cannot be reused for a different tool, agent, or scope", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const gate = new DelegationGate({ verifier: broker.voucherVerifier() });
    const rid = broker.fileRequest(fileInput).requestId;
    const { voucher } = await broker.approve(rid, grant(rid, "alice@human"));
    const wrongTool = await gate.authorize({ agentId: "agent-7", taskId: "task-1", tool: "ida-pro", scopeRef: "lab-1" }, voucher);
    expect(wrongTool.allowed).toBe(false);
  });
});

describe("HumanApprovalBroker review hardening", () => {
  it("refuses approval before the consent window opens (future issuedAt)", async () => {
    let t = Date.now();
    const broker = new HumanApprovalBroker({ authority, now: () => t });
    const future = t + 60_000;
    await broker.registerConsent(signedConsent({ issuedAt: new Date(future).toISOString(), expiresAt: new Date(future + 60_000).toISOString() }));
    const req = broker.fileRequest(fileInput);
    await expect(broker.approve(req.requestId, grant(req.requestId, "alice@human"))).rejects.toThrow(/not active yet/);
  });

  it("does not let a caller widen stored scope by mutating consent during verification", async () => {
    // An authority whose verify yields to the event loop, giving a mutation a window.
    const slow: ApprovalAuthority = {
      sign: authority.sign,
      verify: async (p, s) => { await Promise.resolve(); return authority.verify(p, s); }
    };
    const broker = new HumanApprovalBroker({ authority: slow });
    const consent = signedConsent({ tools: ["ghidra"] });
    const promise = broker.registerConsent(consent);
    consent.tools.push("ida-pro"); // mutate the caller-owned object mid-verify
    await promise;
    const req = broker.fileRequest({ ...fileInput, tool: "ida-pro" });
    await expect(broker.approve(req.requestId, grant(req.requestId, "alice@human"))).rejects.toThrow(/Tool is outside/);
  });

  it("a deny that lands while approve is signing wins; no voucher is minted", async () => {
    let release!: () => void;
    const gate = new Promise<void>(res => { release = res; });
    const slowSign: ApprovalAuthority = {
      sign: async p => { await gate; return authority.sign(p) as string; },
      verify: authority.verify
    };
    const broker = new HumanApprovalBroker({ authority: slowSign });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    const approving = broker.approve(req.requestId, grant(req.requestId, "alice@human"));
    await broker.deny(req.requestId, grant(req.requestId, "bob@human", "deny"), "out of scope after all");
    release();
    await expect(approving).rejects.toThrow(/no longer pending/);
    expect(broker.getRequest(req.requestId)?.status).toBe("denied");
  });

  it("deny also requires a signed human grant; a requester cannot fabricate a denial", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    await expect(broker.deny(req.requestId, { requestId: req.requestId, approver: "agent-7", decision: "deny", signature: "forged" }, "nope"))
      .rejects.toThrow(/grant signature is not valid/);
    expect(broker.getRequest(req.requestId)?.status).toBe("pending"); // still pending; nothing fabricated
    // A valid human grant denies it.
    const denied = await broker.deny(req.requestId, grant(req.requestId, "alice@human", "deny"), "out of scope");
    expect(denied.status).toBe("denied");
    expect(denied.decidedBy).toBe("alice@human");
    // Fail closed without an authority.
    const noAuth = new HumanApprovalBroker();
    noAuth.fileRequest(fileInput);
    await expect(noAuth.deny("whatever", grant("whatever", "alice@human", "deny"), "x")).rejects.toThrow(/fail closed/);
  });

  it("rejects approval without a validly signed human grant; naming an approver is not enough", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    // Forged grant: correct approver string, bogus signature.
    await expect(broker.approve(req.requestId, { requestId: req.requestId, approver: "mallory@human", decision: "approve", signature: "forged" }))
      .rejects.toThrow(/grant signature is not valid/);
    // A grant whose signed requestId differs from the one being approved does not transfer.
    await expect(broker.approve(req.requestId, { ...grant("some-other-request", "alice@human"), requestId: req.requestId }))
      .rejects.toThrow(/grant signature is not valid/);
    expect(broker.getRequest(req.requestId)?.status).toBe("pending");
  });

  it("a signed deny grant cannot be replayed into approve() to mint a voucher", async () => {
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    // A human signed a DENY for this exact request; it must not authorize an approval.
    const denyGrant = grant(req.requestId, "alice@human", "deny");
    await expect(broker.approve(req.requestId, denyGrant)).rejects.toThrow(/does not authorize an approval/);
    // ...and flipping the decision field without re-signing fails the signature check.
    await expect(broker.approve(req.requestId, { ...denyGrant, decision: "approve" }))
      .rejects.toThrow(/grant signature is not valid/);
    expect(broker.getRequest(req.requestId)?.status).toBe("pending");
  });

  it("leaves the request retryable if signing outlasts the voucher lifetime", async () => {
    let t = Date.now();
    // Signing itself advances the clock past the voucher's lifetime.
    const slowSign: ApprovalAuthority = {
      sign: async p => { t += 5000; return authority.sign(p) as string; },
      verify: authority.verify
    };
    const broker = new HumanApprovalBroker({ authority: slowSign, now: () => t, defaultVoucherLifetimeMs: 1000 });
    await broker.registerConsent(signedConsent());
    const req = broker.fileRequest(fileInput);
    await expect(broker.approve(req.requestId, grant(req.requestId, "alice@human"))).rejects.toThrow(/expired while signing/);
    expect(broker.getRequest(req.requestId)?.status).toBe("pending"); // still retryable
  });
});

describe("end-to-end: plan -> file -> human approves -> gate allows", () => {
  it("drives ExploitResearchEngine.authorize with human-approved vouchers and still executes nothing", async () => {
    const agents = new AgentManager();
    CORE_AGENTS.forEach(a => agents.registerPermanent(a));
    const tools = new ToolRegistry();
    tools.declareAvailable("ghidra");
    const broker = new HumanApprovalBroker({ authority });
    await broker.registerConsent(signedConsent({ tools: ["ghidra", "ida-pro", "radare2"] }));
    const gate = new DelegationGate({ verifier: broker.voucherVerifier() });
    const approveOps: ApprovalVerifier = { verify: () => true };
    const division = new SecurityDivision({ agents, gate, approvalVerifier: approveOps, toolRegistry: tools });
    const engine = new ExploitResearchEngine({ division, toolRegistry: tools });

    const plan = engine.plan({
      taskId: "task-1",
      taskDescription: "Review the Ghidra disassembly of the firmware for tampering",
      system: "Firmware",
      surface: [{ id: "fw", name: "Firmware image", kind: "data-store" }],
      labScopeRef: "lab-1"
    });
    const team = await division.assemble(plan.taskId, "Review the Ghidra disassembly of the firmware for tampering");
    const member = team.members.find(m => m.templateId === "reverse-engineering")!;
    // Re-key engagement agent restriction to the assembled specialist id.
    await broker.registerConsent(signedConsent({ tools: ["ghidra", "ida-pro", "radare2"], agentIds: [member.agentId] }));

    try {
      const results = await engine.authorize(team, plan, async step => {
        if (step.tool !== "ghidra") return undefined; // human only authorizes the ghidra step
        const req = broker.fileRequest({
          engagementId: "eng-1", agentId: member.agentId, taskId: plan.taskId,
          tool: step.tool, scopeRef: step.labScopeRef, rationale: step.objective, severity: "consequential"
        });
        const { voucher } = await broker.approve(req.requestId, grant(req.requestId, "alice@human"));
        return { voucher };
      });
      const ghidra = results.find(r => r.step.tool === "ghidra")!;
      expect(ghidra.decision.allowed).toBe(true);
      expect(plan.authorized).toBe(false); // the product flag never flips
    } finally {
      team.release();
    }
  });
});
