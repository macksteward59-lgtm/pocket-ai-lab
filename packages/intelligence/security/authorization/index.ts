/**
 * Human-in-the-loop authorization surface.
 *
 * A consequential decision by the autonomous system pauses for a human. The
 * human reviews and either denies or approves; approval (bounded by a signed
 * engagement consent) mints the single-use voucher the DelegationGate verifies.
 * Nothing here executes a tool, and the system cannot approve its own decision.
 */
export {
  HumanApprovalBroker, ApprovalError, approvalGrantPayload,
  type ApprovalAuthority, type EngagementConsent, type DecisionSeverity,
  type ApprovalRequest, type ApprovalGrant, type GrantDecision, type ApprovalResult, type HumanApprovalBrokerOptions
} from "./humanApproval";
