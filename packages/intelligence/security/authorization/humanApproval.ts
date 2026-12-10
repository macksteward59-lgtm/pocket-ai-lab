/**
 * Human-in-the-loop approval for consequential decisions.
 *
 * When the autonomous system is about to take a consequential or "dire" step,
 * it does not act. It *files a request* and stops. A human reviews pending
 * requests and either approves or denies. Only a human approval mints a signed,
 * single-use `DelegationVoucher` -- the exact artifact the existing
 * `DelegationGate` already verifies before any tool may be used.
 *
 * This is the opposite of a self-authorizing mode:
 * - Nothing here executes a tool. It produces an approval decision and, on
 *   approval, a voucher. Execution stays the host's responsibility behind the
 *   gate.
 * - The system cannot approve its own request: `approve()` requires a human
 *   approver identity distinct from the requesting agent.
 * - Approval is bounded by a human-authored, signed `EngagementConsent` record
 *   (which targets, which tools, until when). An approval that is not covered by
 *   an active consent is refused.
 * - Signatures are produced and checked by an injected `ApprovalAuthority` (a
 *   human-held key). This module never fabricates a signature; with no authority
 *   configured it fails closed. `allowed` on the resulting gate decision is not
 *   the product `authorized` flag, which stays false.
 */
import type { DelegationVoucher, VoucherVerifier } from "../delegation";

/** Produces and verifies signatures with a human-held key. Injected; never stubbed with randomness. */
export interface ApprovalAuthority {
  sign(payload: string): string | Promise<string>;
  verify(payload: string, signature: string): boolean | Promise<boolean>;
}

/** A human-authored authorization for a scoped engagement. Signed out of band by the ApprovalAuthority. */
export interface EngagementConsent {
  engagementId: string;
  /** The human who authorized this engagement. */
  approver: string;
  /** Lab scope references this engagement may touch. */
  scopeRefs: string[];
  /** Tool ids permitted in this engagement. */
  tools: string[];
  /** Optional restriction to specific agent ids. Empty/absent means any requesting agent. */
  agentIds?: string[];
  issuedAt: string;
  expiresAt: string;
  /** Signature over the canonical record (every field above except this one). */
  signature: string;
}

export type DecisionSeverity = "routine" | "consequential" | "dire";

export interface ApprovalRequest {
  requestId: string;
  engagementId: string;
  agentId: string;
  taskId: string;
  tool: string;
  scopeRef: string;
  /** Why the autonomous system wants to take this step. Shown to the human reviewer. */
  rationale: string;
  severity: DecisionSeverity;
  filedAt: string;
  status: "pending" | "approved" | "denied";
  /** Set once a human decides. */
  decidedBy?: string;
  decidedAt?: string;
  reason?: string;
}

export type GrantDecision = "approve" | "deny";

/**
 * Proof that a human made a specific decision on a specific request. The approver
 * signs a canonical `{approver, decision, requestId}` payload with the
 * ApprovalAuthority (the human-held key) out of band; `approve()`/`deny()` verify
 * it before acting. The decision is part of the signed payload, so an "approve"
 * grant cannot be replayed as a denial and -- critically -- a "deny" grant cannot
 * be replayed into `approve()` to mint a voucher. A caller cannot decide by merely
 * naming an approver: only someone with the human key can produce a grant that
 * verifies.
 */
export interface ApprovalGrant {
  requestId: string;
  approver: string;
  decision: GrantDecision;
  signature: string;
}

export interface ApprovalResult {
  request: ApprovalRequest;
  /** Minted only on approval; this is what the caller hands to the DelegationGate. */
  voucher?: DelegationVoucher;
}

export class ApprovalError extends Error {}

export interface HumanApprovalBrokerOptions {
  /** Required to register consent and mint vouchers. Absent means fail closed. */
  authority?: ApprovalAuthority;
  /** Injectable clock (ms). */
  now?: () => number;
  /** Default minted-voucher lifetime, capped by the consent's own expiry. Default 15 minutes. */
  defaultVoucherLifetimeMs?: number;
}

/** Canonical JSON: sorted keys, stable arrays. Used for every signed payload. */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(k => `${JSON.stringify(k)}:${canonicalize(record[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function consentPayload(consent: EngagementConsent): string {
  const { signature, ...rest } = consent;
  return canonicalize(rest);
}

function voucherPayload(v: Omit<DelegationVoucher, "signature">): string {
  return canonicalize(v);
}

/** The payload a human signs to grant a specific decision on a specific request. */
export function approvalGrantPayload(requestId: string, approver: string, decision: GrantDecision): string {
  return canonicalize({ approver, decision, requestId });
}

export class HumanApprovalBroker {
  private readonly authority?: ApprovalAuthority;
  private readonly now: () => number;
  private readonly defaultLifetimeMs: number;
  private readonly consents = new Map<string, EngagementConsent>();
  private readonly requests = new Map<string, ApprovalRequest>();
  private counter = 0;

  constructor(options: HumanApprovalBrokerOptions = {}) {
    this.authority = options.authority;
    this.now = options.now ?? (() => Date.now());
    this.defaultLifetimeMs = options.defaultVoucherLifetimeMs ?? 15 * 60 * 1000;
  }

  /** Registers a human-authored consent after verifying its signature. Throws if it does not verify. */
  async registerConsent(consent: EngagementConsent): Promise<void> {
    if (!this.authority) throw new ApprovalError("No ApprovalAuthority configured (fail closed)");
    if (!consent?.engagementId?.trim()) throw new ApprovalError("engagementId is required");
    if (!consent.approver?.trim()) throw new ApprovalError("A human approver identity is required");
    if (!consent.scopeRefs?.length) throw new ApprovalError("Consent must list at least one scopeRef");
    if (!consent.tools?.length) throw new ApprovalError("Consent must list at least one tool");
    // Snapshot the caller-owned object up front, then verify and store that same
    // immutable copy. Otherwise a caller could mutate scopeRefs/tools during the
    // async verify and have permissions stored that the signature never covered.
    // Omit agentIds entirely when absent, so the canonical payload matches what
    // was signed (an explicit `agentIds: undefined` key would change it).
    const snapshot: EngagementConsent = {
      ...consent,
      scopeRefs: [...consent.scopeRefs],
      tools: [...consent.tools],
      ...(consent.agentIds ? { agentIds: [...consent.agentIds] } : {})
    };
    const issued = Date.parse(snapshot.issuedAt);
    const expires = Date.parse(snapshot.expiresAt);
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued) {
      throw new ApprovalError("Consent timestamps are invalid");
    }
    let valid = false;
    try { valid = (await this.authority.verify(consentPayload(snapshot), snapshot.signature)) === true; } catch { valid = false; }
    if (!valid) throw new ApprovalError("Consent signature is not valid");
    this.consents.set(snapshot.engagementId, snapshot);
  }

  /** The autonomous system files a consequential decision for review. It does NOT proceed. */
  fileRequest(input: Omit<ApprovalRequest, "requestId" | "filedAt" | "status" | "decidedBy" | "decidedAt" | "reason">): ApprovalRequest {
    for (const field of ["engagementId", "agentId", "taskId", "tool", "scopeRef"] as const) {
      if (!input[field]?.trim()) throw new ApprovalError(field + " is required");
    }
    const request: ApprovalRequest = {
      ...input,
      requestId: "req-" + (++this.counter) + "-" + Math.random().toString(36).slice(2),
      filedAt: new Date(this.now()).toISOString(),
      status: "pending"
    };
    this.requests.set(request.requestId, request);
    return { ...request };
  }

  listPending(): ApprovalRequest[] {
    return [...this.requests.values()].filter(r => r.status === "pending").map(r => ({ ...r }));
  }

  getRequest(requestId: string): ApprovalRequest | undefined {
    const r = this.requests.get(requestId);
    return r ? { ...r } : undefined;
  }

  /**
   * A human approves a pending request. The caller must present an `ApprovalGrant`
   * the human signed with the ApprovalAuthority: naming an approver is not enough,
   * since only the human key can produce a grant that verifies. Mints a single-use
   * voucher only if the grant verifies and an active, matching consent covers the
   * request. The approver must differ from the requesting agent: the system
   * cannot approve itself.
   */
  async approve(requestId: string, grant: ApprovalGrant): Promise<ApprovalResult> {
    if (!this.authority) throw new ApprovalError("No ApprovalAuthority configured (fail closed)");
    const approver = grant?.approver?.trim();
    if (!approver) throw new ApprovalError("A human approver identity is required");
    if (grant.requestId !== requestId) throw new ApprovalError("Approval grant is for a different request");
    if (grant.decision !== "approve") throw new ApprovalError("Grant does not authorize an approval");
    if (!grant.signature?.trim()) throw new ApprovalError("Approval grant must be signed");
    const request = this.requests.get(requestId);
    if (!request) throw new ApprovalError("Unknown request: " + requestId);
    if (request.status !== "pending") throw new ApprovalError("Request is not pending: " + request.status);
    if (approver === request.agentId) throw new ApprovalError("The requesting agent cannot approve its own decision");

    let grantValid = false;
    try { grantValid = (await this.authority.verify(approvalGrantPayload(requestId, approver, "approve"), grant.signature)) === true; } catch { grantValid = false; }
    if (!grantValid) throw new ApprovalError("Approval grant signature is not valid");

    const consent = this.consents.get(request.engagementId);
    if (!consent) throw new ApprovalError("No consent registered for engagement " + request.engagementId);
    const now = this.now();
    if (now < Date.parse(consent.issuedAt)) throw new ApprovalError("Engagement consent is not active yet");
    if (Date.parse(consent.expiresAt) <= now) throw new ApprovalError("Engagement consent has expired");
    if (!consent.scopeRefs.includes(request.scopeRef)) throw new ApprovalError("Scope is outside the consented engagement: " + request.scopeRef);
    if (!consent.tools.includes(request.tool)) throw new ApprovalError("Tool is outside the consented engagement: " + request.tool);
    if (consent.agentIds?.length && !consent.agentIds.includes(request.agentId)) {
      throw new ApprovalError("Agent is outside the consented engagement: " + request.agentId);
    }

    const issuedAt = new Date(now).toISOString();
    const lifetime = Math.min(this.defaultLifetimeMs, Date.parse(consent.expiresAt) - now);
    const unsigned: Omit<DelegationVoucher, "signature"> = {
      voucherId: "vch-" + request.requestId,
      agentId: request.agentId,
      taskId: request.taskId,
      tool: request.tool,
      scopeRef: request.scopeRef,
      issuedAt,
      expiresAt: new Date(now + lifetime).toISOString()
    };
    const voucher: DelegationVoucher = { ...unsigned, signature: await this.authority.sign(voucherPayload(unsigned)) };

    // Signing is async: re-check after it so a deny() (or another approve) that
    // landed meanwhile wins. Never mint a voucher for a no-longer-pending request.
    if (request.status !== "pending") throw new ApprovalError("Request is no longer pending: " + request.status);
    // If signing took so long the voucher is already expired, leave the request
    // pending (retryable) rather than approving it with a dead-on-arrival voucher.
    if (this.now() >= Date.parse(voucher.expiresAt)) throw new ApprovalError("Voucher expired while signing; retry");
    request.status = "approved";
    request.decidedBy = approver;
    request.decidedAt = issuedAt;
    return { request: { ...request }, voucher };
  }

  /**
   * A human denies a pending request. Like approve(), this requires a verified
   * ApprovalGrant signed with the ApprovalAuthority: a decision -- in either
   * direction -- must carry human proof, so an autonomous requester cannot
   * fabricate a denial or cancel an in-flight approve() by changing the status.
   * No voucher is minted.
   */
  async deny(requestId: string, grant: ApprovalGrant, reason: string): Promise<ApprovalRequest> {
    if (!this.authority) throw new ApprovalError("No ApprovalAuthority configured (fail closed)");
    const approver = grant?.approver?.trim();
    if (!approver) throw new ApprovalError("A human approver identity is required");
    if (grant.requestId !== requestId) throw new ApprovalError("Approval grant is for a different request");
    if (grant.decision !== "deny") throw new ApprovalError("Grant does not authorize a denial");
    if (!grant.signature?.trim()) throw new ApprovalError("Approval grant must be signed");
    const request = this.requests.get(requestId);
    if (!request) throw new ApprovalError("Unknown request: " + requestId);
    if (request.status !== "pending") throw new ApprovalError("Request is not pending: " + request.status);

    let valid = false;
    try { valid = (await this.authority.verify(approvalGrantPayload(requestId, approver, "deny"), grant.signature)) === true; } catch { valid = false; }
    if (!valid) throw new ApprovalError("Approval grant signature is not valid");

    // Re-check after the async verify so a concurrent decision still wins.
    if (request.status !== "pending") throw new ApprovalError("Request is no longer pending: " + request.status);
    request.status = "denied";
    request.decidedBy = approver;
    request.decidedAt = new Date(this.now()).toISOString();
    request.reason = reason;
    return { ...request };
  }

  /** A VoucherVerifier the DelegationGate can use: it verifies the authority's signature over the voucher. */
  voucherVerifier(): VoucherVerifier {
    return {
      verify: async (voucher: DelegationVoucher) => {
        if (!this.authority) return false;
        const { signature, ...unsigned } = voucher;
        try { return (await this.authority.verify(voucherPayload(unsigned), signature)) === true; } catch { return false; }
      }
    };
  }
}
