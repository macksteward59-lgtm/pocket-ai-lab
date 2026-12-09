# Human-in-the-loop authorization

When the autonomous system is about to take a **consequential or "dire"** step,
it does not act. It files a request and stops. A **human** reviews it and either
denies or approves. This is the authorized counterpart to the offensive-research
planner — and the deliberate opposite of a self-authorizing mode.

Code: `packages/intelligence/security/authorization/humanApproval.ts`
(`HumanApprovalBroker`), re-exported from `packages/intelligence/index.ts`.

## Flow
```
autonomous system                      human                         gate
-----------------                      -----                         ----
plan a consequential step
   |
   v
broker.fileRequest(...)  --------->  listPending()
  (status: pending; nothing runs)      review rationale + severity
                                       |
                                 approve(requestId, approver)   deny(...)
                                       |  (bounded by signed EngagementConsent)
                                       v
                              mints a single-use DelegationVoucher
                                       |
   <---------------------------------- |
   |
   v
DelegationGate.authorize(request, voucher)  -> allowed: true/false
   |
   v
host executes the step (outside this package) and records evidence
```

## Guarantees
- **Fail closed.** No `ApprovalAuthority` (a human-held signing key) → consent
  cannot register and no voucher can be minted. Signatures are produced and
  checked by the injected authority; this module never fabricates one.
- **The system cannot approve itself.** `approve()` requires a human approver
  identity distinct from the requesting agent id.
- **Bounded by consent.** An approval is refused unless an active, signed
  `EngagementConsent` covers the request's scope, tool, agent, and time window.
  Minted vouchers are single-use and never outlive the consent.
- **Nothing executes here.** The broker produces decisions and vouchers.
  Execution stays the host's responsibility behind the `DelegationGate`, and the
  product `authorized` flag stays false — `allowed` on a gate decision is not it.

## Wiring with the exploit research engine
```ts
const broker = new HumanApprovalBroker({ authority });        // authority = human-held key
await broker.registerConsent(signedEngagementConsent);        // human authorizes scope+tools+window
const gate = new DelegationGate({ verifier: broker.voucherVerifier() });
const division = new SecurityDivision({ agents, gate, approvalVerifier, toolRegistry });
const engine = new ExploitResearchEngine({ division, toolRegistry });

const plan = engine.plan({ taskId, taskDescription, system, surface, labScopeRef });
const team = await division.assemble(plan.taskId, taskDescription);
const results = await engine.authorize(team, plan, async step => {
  const req = broker.fileRequest({ engagementId, agentId, taskId, tool: step.tool!, scopeRef: step.labScopeRef, rationale: step.objective, severity: "consequential" });
  const { voucher } = await broker.approve(req.requestId, humanApprover); // a person acts here
  return { voucher };
});
```

## Tests
`npm run test:engine` runs `human-approval`: fail-closed-without-authority,
signature rejection, pending-without-acting, self-approval refusal,
out-of-scope/out-of-tool/expired refusal, single-use voucher accepted by the
gate, and an end-to-end plan → file → human approve → gate-allows flow that
still executes nothing.

## Known limitations
- Consent and request state are in-memory and per process.
- The `ApprovalAuthority` (key management, who may sign) is host-supplied; no key
  store ships here.
- This is the authorization decision surface, not an execution host. Running an
  approved step and recording its evidence via `buildEvidenceReport` remains the
  host's responsibility.
