/**
 * Attack-path planning (the PentestGPT-style stage of the exploit research
 * engine).
 *
 * Pure and side-effect free. Given a STRIDE threat model, the matched security
 * specialists, and the tool registry, it proposes an ordered sequence of
 * research steps -- recon, analysis, validation, reporting -- each bound to the
 * isolated ExploitGym lab scope. Like the real PentestGPT, it *advises*: every
 * step is a proposal a human must authorize. It emits no exploit code, no
 * payloads, and no command lines, and it never executes a step. Each step
 * carries `authorized: false` and `requiresHumanApproval: true`.
 */
import type { SecuritySpecialistId } from "../../agents/AgentManager";
import type { ToolRegistry } from "../tools";
import type { StrideCategory, ThreatModel } from "./strideThreatModel";

export type StepPhase = "recon" | "analysis" | "validation" | "reporting";

export interface ProposedStep {
  /** Stable, deterministic id. */
  id: string;
  phase: StepPhase;
  specialist: SecuritySpecialistId;
  /** Tool id from the registry this step would request, if any. A reporting or manual step has none. */
  tool?: string;
  /** Threat ids this step helps investigate. */
  threatIds: string[];
  /** Plain-language objective. Never a payload or command line. */
  objective: string;
  /** Every step is confined to this ExploitGym lab scope reference. */
  labScopeRef: string;
  /** True when the tool is "active" (touches live systems / runs code) and needs a per-use approval. */
  requiresApproval: boolean;
  authorized: false;
  requiresHumanApproval: true;
}

export interface PlanAttackPathsInput {
  taskId: string;
  threatModel: ThreatModel;
  /** Specialists the security router matched for this task. */
  specialists: SecuritySpecialistId[];
  /** ExploitGym lab scope. Planning fails closed without it: nothing may be proposed against an unscoped target. */
  labScopeRef: string;
  tools: ToolRegistry;
}

export class AttackPlanError extends Error {}

/** Which STRIDE categories each specialist is best placed to investigate. */
const SPECIALIST_FOCUS: Record<SecuritySpecialistId, StrideCategory[]> = {
  "microsoft-cloud": ["elevation-of-privilege", "information-disclosure", "tampering"],
  "identity-security": ["spoofing", "elevation-of-privilege", "repudiation"],
  "windows-internals": ["elevation-of-privilege", "tampering", "information-disclosure"],
  "reverse-engineering": ["tampering", "information-disclosure"],
  "ai-security": ["information-disclosure", "tampering", "spoofing"],
  "network-protocols": ["spoofing", "information-disclosure", "denial-of-service"]
};

function step(s: Omit<ProposedStep, "authorized" | "requiresHumanApproval">): ProposedStep {
  return { ...s, authorized: false, requiresHumanApproval: true };
}

/**
 * Builds an ordered research plan. Steps are grouped by phase so that recon and
 * static analysis always precede any validation step. The plan is advisory: it
 * confers no permission, and `ExploitResearchEngine.authorize` must route every
 * tool-bound step through the delegation gate before anything could run.
 */
export function planAttackPaths(input: PlanAttackPathsInput): ProposedStep[] {
  if (!input?.taskId?.trim()) throw new AttackPlanError("taskId is required");
  if (!input.labScopeRef?.trim()) throw new AttackPlanError("A labScopeRef (ExploitGym scope) is required; planning fails closed without one");
  if (!input.specialists?.length) throw new AttackPlanError("At least one matched specialist is required");

  const { threatModel, specialists, labScopeRef, tools } = input;
  const recon: ProposedStep[] = [];
  const analysis: ProposedStep[] = [];

  for (const specialist of specialists) {
    const focus = new Set(SPECIALIST_FOCUS[specialist] ?? []);
    const relevant = threatModel.threats.filter(t => focus.has(t.category));
    const threatIds = relevant.map(t => t.id);

    // Tools this specialist may request, in registry order; analysis tools first.
    const candidateTools = tools.list()
      .filter(tool => tool.specialists.includes(specialist))
      .sort((a, b) => Number(a.mode === "active") - Number(b.mode === "active"));

    recon.push(step({
      id: `recon-${specialist}`,
      phase: "recon",
      specialist,
      threatIds,
      objective: `Map the attack surface relevant to the ${specialist} specialist and enumerate which modeled threats apply within the lab scope.`,
      labScopeRef,
      requiresApproval: false
    }));

    if (candidateTools.length === 0) {
      analysis.push(step({
        id: `analysis-${specialist}-manual`,
        phase: "analysis",
        specialist,
        threatIds,
        objective: `Manually review the ${specialist} surface against its modeled threats. No catalog tool is available for this specialist; a human analyst performs this step.`,
        labScopeRef,
        requiresApproval: false
      }));
      continue;
    }

    for (const tool of candidateTools) {
      analysis.push(step({
        id: `analysis-${specialist}-${tool.id}`,
        phase: "analysis",
        specialist,
        tool: tool.id,
        threatIds,
        objective: `Use ${tool.name} to statically review the in-scope target for the modeled threats, documenting observations only.`,
        labScopeRef,
        requiresApproval: tool.mode === "active"
      }));
    }
  }

  const validation = step({
    id: "validation",
    phase: "validation",
    // The permanent Validator role owns independent confirmation; attribute the
    // step to the first specialist so it still routes through a team member.
    specialist: specialists[0],
    threatIds: threatModel.threats.map(t => t.id),
    objective: "Independently reproduce any observation that analysis flagged, inside the lab scope, to confirm it is real before it is reported.",
    labScopeRef,
    requiresApproval: false
  });

  const reporting = step({
    id: "reporting",
    phase: "reporting",
    specialist: specialists[0],
    threatIds: [],
    objective: "Assemble confirmed observations into an evidence report via buildEvidenceReport; unconfirmed items are recorded as hypotheses, not findings.",
    labScopeRef,
    requiresApproval: false
  });

  return [...recon, ...analysis, validation, reporting];
}
