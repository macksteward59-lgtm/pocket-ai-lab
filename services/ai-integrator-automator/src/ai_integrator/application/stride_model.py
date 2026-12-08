"""Local STRIDE notes from an architecture descriptor.

This module does not import or launch STRIDE-GPT, does not call a model, and
does not contact the hosts named in the descriptor. Review still requires the
existing allowlist and keeps ``requires_human_approval`` true.
"""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

_SENSITIVE = ("password", "secret", "token", "credential", "session", "pii", "ssn")
_PRIVILEGED = ("admin", "privilege", "root", "sudo")
_CLEARTEXT = {"http", "cleartext"}


class ArchitectureComponent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=80)
    kind: Literal["actor", "process", "datastore", "external"]
    target_uri: str = Field(min_length=1, max_length=500)
    trust_zone: str = Field(default="unspecified", max_length=80)


class ArchitectureFlow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: str = Field(min_length=1, max_length=80)
    destination: str = Field(min_length=1, max_length=80)
    data: str = Field(min_length=1, max_length=200)
    protocol: str = Field(default="unspecified", max_length=40)
    crosses_trust_boundary: bool = False
    authenticated: bool = False
    integrity_protected: bool = False
    logged: bool = False


class ArchitectureDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=120)
    summary: str = Field(default="", max_length=500)
    components: list[ArchitectureComponent] = Field(min_length=1, max_length=40)
    flows: list[ArchitectureFlow] = Field(default_factory=list, max_length=80)


class ThreatItem(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    threat_type: str = Field(min_length=1, max_length=80, alias="Threat Type")
    scenario: str = Field(min_length=1, max_length=500, alias="Scenario")
    potential_impact: str = Field(min_length=1, max_length=500, alias="Potential Impact")
    component: str = Field(min_length=1, max_length=80, alias="Component")
    target: str = Field(min_length=1, max_length=500, alias="Target")


class AttackNode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=16)
    label: str = Field(min_length=1, max_length=120)
    children: list["AttackNode"] = Field(default_factory=list)


class AttackTree(BaseModel):
    model_config = ConfigDict(extra="forbid")

    nodes: list[AttackNode] = Field(default_factory=list)


class StrideModel(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source: Literal["stride"] = "stride"
    application: str
    target_uri: str
    authorized: Literal[False] = False
    executes: Literal[False] = False
    threat_model: list[ThreatItem]
    improvement_suggestions: list[str]
    attack_tree: AttackTree


def _label(text: str) -> str:
    return " ".join(text.split())[:120] or "recorded"


def _contains(text: str, words: tuple[str, ...]) -> bool:
    lowered = text.lower()
    return any(word in lowered for word in words)


class StrideThreatModelProducer:
    """Turn a descriptor into STRIDE records and an attack tree of those records."""

    def produce(self, descriptor: ArchitectureDescriptor) -> StrideModel:
        components = {item.name: item for item in descriptor.components}
        threats: list[ThreatItem] = []
        seen: set[tuple[str, str, str]] = set()
        for flow in descriptor.flows:
            destination = components.get(flow.destination)
            if destination is None or len(threats) >= 80:
                continue
            for kind, scenario, impact in _conditions(flow, destination):
                key = (kind, destination.name, scenario)
                if key in seen:
                    continue
                seen.add(key)
                threats.append(ThreatItem(
                    threat_type=kind,
                    scenario=scenario,
                    potential_impact=impact,
                    component=destination.name,
                    target=destination.target_uri,
                ))
                if len(threats) >= 80:
                    break
        return StrideModel(
            application=descriptor.name,
            target_uri=descriptor.components[0].target_uri,
            threat_model=threats,
            improvement_suggestions=_suggestions(threats),
            attack_tree=_tree(descriptor.name, threats),
        )

    def review(self, descriptor: ArchitectureDescriptor, orchestrator):
        model = self.produce(descriptor)
        envelope = orchestrator.review_raw_telemetry("stride", model.model_dump_json(by_alias=True))
        return model, envelope


def _conditions(flow: ArchitectureFlow, destination: ArchitectureComponent) -> list[tuple[str, str, str]]:
    notes: list[tuple[str, str, str]] = []
    subject = f"{flow.data} from {flow.source} to {destination.name}"
    if flow.crosses_trust_boundary and not flow.authenticated:
        notes.append((
            "Spoofing",
            f"The descriptor does not record authentication on the flow of {subject}.",
            f"{destination.name} may accept an unverified caller.",
        ))
    if not flow.integrity_protected:
        notes.append((
            "Tampering",
            f"The descriptor does not record integrity protection for {subject}.",
            f"{destination.name} may accept modified data.",
        ))
    if not flow.logged:
        notes.append((
            "Repudiation",
            f"The descriptor does not record an audit log for {subject}.",
            f"Actions involving {destination.name} may be deniable.",
        ))
    if _contains(flow.data, _SENSITIVE) or flow.protocol.lower() in _CLEARTEXT:
        notes.append((
            "Information Disclosure",
            f"The descriptor records {subject} over {flow.protocol}.",
            f"Data described for {destination.name} may be readable by an unintended party.",
        ))
    if flow.crosses_trust_boundary and destination.kind == "process":
        notes.append((
            "Denial of Service",
            f"The descriptor shows {destination.name} reachable across a trust boundary without a recorded limit.",
            f"{destination.name} may be exhausted by unbounded requests.",
        ))
    if _contains(flow.data, _PRIVILEGED) or _contains(destination.name, _PRIVILEGED):
        notes.append((
            "Elevation of Privilege",
            f"The descriptor names a privileged boundary on the flow of {subject}.",
            f"The privilege boundary recorded for {destination.name} may not hold.",
        ))
    return notes


def _suggestions(threats: list[ThreatItem]) -> list[str]:
    suggestions: list[str] = []
    seen: set[str] = set()
    for threat in threats:
        if threat.threat_type in seen:
            continue
        seen.add(threat.threat_type)
        suggestions.append(
            f"Review the {threat.threat_type} note for {threat.component} in your own change process. "
            "This pipeline does not contact the target."
        )
        if len(suggestions) >= 12:
            break
    return suggestions


def _tree(application: str, threats: list[ThreatItem]) -> AttackTree:
    if not threats:
        return AttackTree(nodes=[])
    grouped: dict[str, list[ThreatItem]] = {}
    for threat in threats:
        grouped.setdefault(threat.threat_type, []).append(threat)
    categories: list[AttackNode] = []
    category_index = 0
    leaf_index = 0
    for kind, items in grouped.items():
        category_index += 1
        leaves: list[AttackNode] = []
        for item in items:
            leaf_index += 1
            leaves.append(AttackNode(
                id=f"C{leaf_index}",
                label=_label(f"{kind} on {item.component}"),
                children=[],
            ))
        categories.append(AttackNode(id=f"B{category_index}", label=_label(kind), children=leaves))
    return AttackTree(nodes=[AttackNode(id="A1", label=_label(f"Threats recorded for {application}"), children=categories)])


AttackNode.model_rebuild()
