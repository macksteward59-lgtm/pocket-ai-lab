/**
 * Offensive-research side of the Security Division.
 *
 * A non-executing, human-gated exploit *research* engine. It plans (STRIDE
 * threat model -> PentestGPT-style attack paths) and routes every actionable
 * step through the existing delegation gate for a verified human approval. It
 * holds no payloads and runs nothing. `authorized` is the constant `false`;
 * only a human, through the gate, permits a step, and execution stays outside
 * this package. There is intentionally no self-authorizing mode.
 */
export {
  buildThreatModel, ThreatModelError, STRIDE_CATEGORIES,
  type StrideCategory, type SurfaceKind, type AttackSurfaceElement,
  type ThreatModelInput, type Threat, type ThreatModel, type SeverityHint
} from "./strideThreatModel";
export {
  planAttackPaths, AttackPlanError,
  type StepPhase, type ProposedStep, type PlanAttackPathsInput
} from "./attackPathPlanner";
export {
  ExploitResearchEngine, ExploitPlanError,
  type ExploitPlanInput, type ExploitPlan, type StepCredentials,
  type StepCredentialResolver, type StepAuthorization
} from "./ExploitResearchEngine";
