/**
 * STRIDE threat modeling (the StrideGPT-style stage of the exploit research
 * engine).
 *
 * Pure and side-effect free. It maps a described attack surface to candidate
 * STRIDE threats using the classic STRIDE-per-element matrix. This is design
 * analysis: it names what *could* go wrong so a human can plan a review. It
 * never confirms a vulnerability, produces exploit code, authorizes a test, or
 * runs anything. `authorized` is the constant `false`.
 */

/** The six STRIDE threat categories. */
export type StrideCategory =
  | "spoofing"
  | "tampering"
  | "repudiation"
  | "information-disclosure"
  | "denial-of-service"
  | "elevation-of-privilege";

export const STRIDE_CATEGORIES: StrideCategory[] = [
  "spoofing", "tampering", "repudiation",
  "information-disclosure", "denial-of-service", "elevation-of-privilege"
];

/** Data-flow-diagram element kinds. Each is susceptible to a known subset of STRIDE. */
export type SurfaceKind = "external-entity" | "process" | "data-flow" | "data-store" | "trust-boundary";

export interface AttackSurfaceElement {
  id: string;
  name: string;
  kind: SurfaceKind;
  /** Plain-language description. Rejected if it reads like exploit code (see validation). */
  description?: string;
  /** Threats on a boundary-crossing element are hinted one level more severe. */
  crossesTrustBoundary?: boolean;
}

export interface ThreatModelInput {
  system: string;
  elements: AttackSurfaceElement[];
}

export type SeverityHint = "low" | "medium" | "high";

export interface Threat {
  /** `stride-<elementId>-<category>`. Stable and deterministic. */
  id: string;
  elementId: string;
  elementName: string;
  category: StrideCategory;
  title: string;
  rationale: string;
  severityHint: SeverityHint;
}

export interface ThreatModel {
  system: string;
  threats: Threat[];
  /** This is advisory design analysis, never an authorization. */
  authorized: false;
}

export class ThreatModelError extends Error {}

/** The canonical STRIDE-per-element matrix: which categories apply to each DFD element kind. */
const STRIDE_PER_ELEMENT: Record<SurfaceKind, StrideCategory[]> = {
  "external-entity": ["spoofing", "repudiation"],
  "process": ["spoofing", "tampering", "repudiation", "information-disclosure", "denial-of-service", "elevation-of-privilege"],
  "data-flow": ["tampering", "information-disclosure", "denial-of-service"],
  "data-store": ["tampering", "repudiation", "information-disclosure", "denial-of-service"],
  "trust-boundary": ["tampering", "information-disclosure", "elevation-of-privilege"]
};

const CATEGORY_LABEL: Record<StrideCategory, string> = {
  "spoofing": "Spoofing",
  "tampering": "Tampering",
  "repudiation": "Repudiation",
  "information-disclosure": "Information disclosure",
  "denial-of-service": "Denial of service",
  "elevation-of-privilege": "Elevation of privilege"
};

const CATEGORY_RATIONALE: Record<StrideCategory, string> = {
  "spoofing": "an actor may impersonate a legitimate identity",
  "tampering": "data or state may be modified without authorization",
  "repudiation": "an action may be performed without an attributable, non-forgeable record",
  "information-disclosure": "data may be exposed to a party not entitled to it",
  "denial-of-service": "availability may be degraded or exhausted",
  "elevation-of-privilege": "an actor may gain rights beyond those granted"
};

/** Base severity hint per category, raised one level when the element crosses a trust boundary. */
const CATEGORY_BASE_SEVERITY: Record<StrideCategory, SeverityHint> = {
  "spoofing": "medium",
  "tampering": "medium",
  "repudiation": "low",
  "information-disclosure": "medium",
  "denial-of-service": "low",
  "elevation-of-privilege": "high"
};

const SEVERITY_ORDER: SeverityHint[] = ["low", "medium", "high"];

/** Phrases that suggest a description carries exploit code or a payload rather than prose. */
const CODE_LIKE = [/\bfunction\b[^.]*\(/i, /=>\s*\{/, /<script/i, /\bexec\(/i, /\bpayload\s*=/i, /\bselect\b.+\bfrom\b/i, /;\s*drop\s+table/i];

function raiseSeverity(base: SeverityHint, crosses: boolean): SeverityHint {
  if (!crosses) return base;
  return SEVERITY_ORDER[Math.min(SEVERITY_ORDER.indexOf(base) + 1, SEVERITY_ORDER.length - 1)];
}

/**
 * Builds a STRIDE threat model from a described attack surface. Deterministic:
 * the same input always yields the same threats in element-then-category order.
 */
export function buildThreatModel(input: ThreatModelInput): ThreatModel {
  if (!input?.system?.trim()) throw new ThreatModelError("system is required");
  if (!input.elements?.length) throw new ThreatModelError("At least one attack-surface element is required");

  const seen = new Set<string>();
  const threats: Threat[] = [];

  for (const element of input.elements) {
    if (!element?.id?.trim()) throw new ThreatModelError("Every surface element needs an id");
    if (!element.name?.trim()) throw new ThreatModelError("Every surface element needs a name");
    if (seen.has(element.id)) throw new ThreatModelError("Duplicate surface element id: " + element.id);
    seen.add(element.id);
    if (!Object.prototype.hasOwnProperty.call(STRIDE_PER_ELEMENT, element.kind)) throw new ThreatModelError("Unknown surface element kind: " + element.kind);
    if (element.description && CODE_LIKE.some(p => p.test(element.description!))) {
      throw new ThreatModelError("Surface descriptions must be plain language, not exploit code or payloads: " + element.id);
    }

    for (const category of STRIDE_PER_ELEMENT[element.kind]) {
      threats.push({
        id: `stride-${element.id}-${category}`,
        elementId: element.id,
        elementName: element.name,
        category,
        title: `${CATEGORY_LABEL[category]} against ${element.name}`,
        rationale: `As a ${element.kind.replace(/-/g, " ")}, ${element.name} is exposed to ${CATEGORY_LABEL[category].toLowerCase()}: ${CATEGORY_RATIONALE[category]}.`,
        severityHint: raiseSeverity(CATEGORY_BASE_SEVERITY[category], element.crossesTrustBoundary === true)
      });
    }
  }

  return { system: input.system, threats, authorized: false };
}
