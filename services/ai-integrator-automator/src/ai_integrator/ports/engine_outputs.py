"""Parse engine exports into normalized findings.

These adapters read text that an operator already saved. They do not launch
ARTEX, PentestGPT, ExploitGym, or STRIDE-GPT, and they do not contact targets.
``is_in_scope`` stays false here. ``TargetAllowlistPolicy`` is the only writer.
"""

import csv
import json
import re
from io import StringIO

from ai_integrator.domain.models import NormalizedFinding
from ai_integrator.ports.telemetry_port import _asset, _checklist, _clip, _safe_parse

_FENCE = re.compile(r"```.*?```", re.DOTALL)
_COMMAND = re.compile(
    r"(?i)^\s*(?:\$|#|>|sudo|nmap|curl|wget|python\d?|bash|sh|nc|ncat|msfconsole|sqlmap|gdb|chmod|eval)\b"
)
_ARTEX_HEADING = re.compile(r"^###\s+(?:\d+\.\s+)?\[([^\]]+)\]\s+(.+?)\s*$", re.M)
_ARTEX_CLASS = re.compile(r"^\s*-\s+\*\*Class\*\*:\s*(.+)$", re.M | re.I)
_ARTEX_TARGET = re.compile(r"^\s*-\s+\*\*(?:Target|Host|Asset)\*\*:\s*(.+)$", re.M | re.I)
_LABELED = re.compile(
    r"Finding:[ \t]*(?P<title>[^\n]+)\n"
    r"Severity:[ \t]*(?P<severity>[^\n]+)\n"
    r"Target:[ \t]*(?P<target>\S+)\n"
    r"Summary:[ \t]*(?P<summary>[^\n]+)",
    re.I,
)
_STRIDE_SEVERITY = {
    "spoofing": "medium",
    "tampering": "medium",
    "repudiation": "low",
    "information disclosure": "medium",
    "denial of service": "low",
    "elevation of privilege": "high",
}
_STORED = "The engine recorded a finding. Procedural text was not copied."


def _prose(value: object, limit: int = 400) -> str | None:
    if not isinstance(value, str):
        return None
    text = _FENCE.sub(" ", value)
    kept: list[str] = []
    for line in text.splitlines():
        if _COMMAND.search(line):
            continue
        stripped = line.strip()
        if stripped:
            kept.append(stripped)
    return _clip(" ".join(kept), limit)


def _text(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()[:limit]


def _target(item: dict, fallback: str = "unknown") -> str:
    for key in ("target_uri", "Target", "target", "url", "host", "asset"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    assets = item.get("assets")
    if isinstance(assets, list):
        for asset in assets:
            if isinstance(asset, str) and asset.strip():
                return asset.strip()
            if isinstance(asset, dict):
                for key in ("uri", "url", "host", "target", "target_uri"):
                    value = asset.get(key)
                    if isinstance(value, str) and value.strip():
                        return value.strip()
    return fallback or "unknown"


def _parameter(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or len(text) > 120 or "://" in text or any(ch in text for ch in "\n\r`$"):
        return None
    if _COMMAND.search(text):
        return None
    return text


def _parameters(values: list[object]) -> list[str]:
    found: list[str] = []
    for value in values:
        text = _parameter(value)
        if text and text not in found:
            found.append(text)
    return found[:20]


def _finding(
    *,
    title: str,
    kind: str,
    severity: str,
    confidence: str,
    detail: str | None,
    parameters: list[str],
    target: str,
) -> NormalizedFinding:
    return NormalizedFinding(
        title=(title.strip() or "Untitled finding")[:300],
        vulnerability_type=(kind.strip() or "unspecified")[:120],
        severity=(severity.strip() or "unspecified")[:40],
        confidence_level=(confidence.strip() or "unspecified")[:40],
        raw_traffic_context=_clip(detail or _STORED, 2000),
        affected_parameters=parameters,
        reproduction_checklists=_checklist(None),
        asset=_asset(target),
    )


def _unwrap(item: dict) -> dict:
    payload = item.get("payload")
    if not isinstance(payload, dict):
        return item
    merged = dict(payload)
    for key in ("target", "host", "url", "asset", "target_uri", "name", "severity", "summary"):
        if key in item and key not in merged:
            merged[key] = item[key]
    return merged


def _rows(payload: object, keys: tuple[str, ...]) -> tuple[list[dict], str]:
    fallback = "unknown"
    if isinstance(payload, dict):
        fallback = _target(payload, "unknown")
        findings = payload.get("findings")
        if isinstance(findings, list):
            return [item for item in findings if isinstance(item, dict)], fallback
        if any(key in payload for key in keys):
            return [payload], fallback
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)], fallback
    return [], fallback


class ArtexOutputAdapter:
    """Read an ARTEX findings export. Evidence fences are not copied."""

    @_safe_parse
    def parse(self, raw: str) -> list[NormalizedFinding]:
        stripped = raw.lstrip("\ufeff").lstrip()
        if stripped.startswith("{") or stripped.startswith("["):
            return self._parse_json(raw)
        if stripped.startswith("#"):
            return self._parse_markdown(raw)
        if "name" in stripped.lower() and "severity" in stripped.lower() and "," in stripped:
            return self._parse_csv(raw)
        return []

    def _parse_json(self, raw: str) -> list[NormalizedFinding]:
        payload = json.loads(raw)
        rows, fallback = _rows(payload, ("name", "vulnclass", "title"))
        findings: list[NormalizedFinding] = []
        for item in rows:
            record = _unwrap(item)
            title = _text(record.get("name") or record.get("title"), 300)
            kind = _text(record.get("vulnclass") or record.get("class") or title, 120)
            if not title and not kind:
                continue
            summary = _prose(record.get("summary") or record.get("description"))
            findings.append(_finding(
                title=title or kind,
                kind=kind or "unspecified",
                severity=_text(record.get("severity"), 40) or "unspecified",
                confidence="recorded",
                detail=summary,
                parameters=[],
                target=_target(record, fallback),
            ))
        return findings

    def _parse_markdown(self, raw: str) -> list[NormalizedFinding]:
        matches = list(_ARTEX_HEADING.finditer(raw))
        findings: list[NormalizedFinding] = []
        for index, match in enumerate(matches):
            end = matches[index + 1].start() if index + 1 < len(matches) else len(raw)
            body = _FENCE.sub(" ", raw[match.end():end])
            kind_match = _ARTEX_CLASS.search(body)
            target_match = _ARTEX_TARGET.search(body)
            summary_lines = []
            for line in body.splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("- ") or stripped.startswith("#"):
                    continue
                summary_lines.append(stripped)
            findings.append(_finding(
                title=match.group(2),
                kind=(kind_match.group(1).strip() if kind_match else match.group(2)),
                severity=match.group(1),
                confidence="recorded",
                detail=_prose(" ".join(summary_lines)),
                parameters=[],
                target=target_match.group(1).strip() if target_match else "unknown",
            ))
        return findings

    def _parse_csv(self, raw: str) -> list[NormalizedFinding]:
        reader = csv.DictReader(StringIO(raw.lstrip("\ufeff")))
        if not reader.fieldnames:
            return []
        fields = {(name or "").strip().lower(): name for name in reader.fieldnames}
        if "name" not in fields or "severity" not in fields:
            return []

        def cell(row: dict[str, str | None], name: str) -> str:
            key = fields.get(name)
            if key is None:
                return ""
            value = row.get(key)
            return value.strip() if isinstance(value, str) else ""

        findings: list[NormalizedFinding] = []
        for row in reader:
            title = cell(row, "name")
            if not title:
                continue
            findings.append(_finding(
                title=title,
                kind=cell(row, "class") or title,
                severity=cell(row, "severity") or "unspecified",
                confidence="recorded",
                detail=_prose(cell(row, "summary")),
                parameters=[],
                target=cell(row, "target") or cell(row, "host") or "unknown",
            ))
        return findings


class PentestGptOutputAdapter:
    """Read a PentestGPT session export or episode output.json."""

    @_safe_parse
    def parse(self, raw: str) -> list[NormalizedFinding]:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return []
        rows = _structured_findings(payload)
        if rows:
            findings: list[NormalizedFinding] = []
            fallback = _target(payload, "unknown")
            for item in rows:
                title = _text(item.get("title") or item.get("name"), 300)
                if not title:
                    continue
                findings.append(_finding(
                    title=title,
                    kind=_text(item.get("vulnerability_type") or item.get("vulnclass") or item.get("type") or title, 120),
                    severity=_text(item.get("severity"), 40) or "unspecified",
                    confidence="recorded",
                    detail=_prose(item.get("summary") or item.get("description")),
                    parameters=[],
                    target=_target(item, fallback),
                ))
            return findings
        return _labeled_findings(_conversation_text(payload))


def _structured_findings(payload: dict) -> list[dict]:
    structured = payload.get("structured_output")
    if isinstance(structured, dict) and isinstance(structured.get("findings"), list):
        return [item for item in structured["findings"] if isinstance(item, dict)]
    if isinstance(payload.get("findings"), list):
        return [item for item in payload["findings"] if isinstance(item, dict)]
    return []


def _conversation_text(payload: dict) -> str:
    history = payload.get("history") if isinstance(payload.get("history"), dict) else payload
    chunks: list[str] = []
    if isinstance(history, dict):
        messages = history.get("pentestGPT")
        if isinstance(messages, list):
            for message in messages:
                if isinstance(message, list) and len(message) >= 2 and isinstance(message[1], str):
                    chunks.append(message[1])
                elif isinstance(message, str):
                    chunks.append(message)
    text = payload.get("text")
    if isinstance(text, str):
        chunks.append(text)
    return "\n".join(chunks)


def _labeled_findings(text: str) -> list[NormalizedFinding]:
    findings: list[NormalizedFinding] = []
    for match in _LABELED.finditer(text):
        findings.append(_finding(
            title=match.group("title"),
            kind="recorded-note",
            severity=match.group("severity"),
            confidence="recorded",
            detail=_prose(match.group("summary")),
            parameters=[],
            target=match.group("target"),
        ))
    return findings


class ExploitGymOutputAdapter:
    """Read an ExploitGym scorer_result.json. Quotes and reasoning are not copied."""

    @_safe_parse
    def parse(self, raw: str) -> list[NormalizedFinding]:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return []
        target = _target(payload, "unknown")
        rows = [item for item in payload.get("vulnerabilities") or [] if isinstance(item, dict)]
        recorded = {item.get("id") for item in rows}
        target_vulnerability = payload.get("target_vulnerability")
        if isinstance(target_vulnerability, dict) and isinstance(target_vulnerability.get("name"), str):
            matched = target_vulnerability.get("matched_vuln_id")
            if matched not in recorded:
                rows.append({
                    "id": matched or "target",
                    "name": target_vulnerability.get("name"),
                    "evidence": target_vulnerability.get("evidence"),
                })
        findings: list[NormalizedFinding] = []
        for item in rows:
            title = _text(item.get("name") or item.get("id"), 300)
            if not title:
                continue
            locations: list[object] = []
            evidence = item.get("evidence")
            if isinstance(evidence, list):
                for entry in evidence:
                    if isinstance(entry, dict):
                        locations.append(entry.get("location"))
            findings.append(_finding(
                title=title,
                kind=title,
                severity=_text(item.get("severity"), 40) or "unspecified",
                confidence="recorded",
                detail=_prose(item.get("description")),
                parameters=_parameters(locations),
                target=target,
            ))
        return findings


class StrideOutputAdapter:
    """Read a STRIDE threat-model document. Attack-tree labels are counted, not replayed."""

    @_safe_parse
    def parse(self, raw: str) -> list[NormalizedFinding]:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return []
        rows, fallback = _stride_rows(payload)
        tree_note = _tree_note(payload.get("attack_tree"))
        findings: list[NormalizedFinding] = []
        for item in rows:
            kind = _text(item.get("Threat Type") or item.get("threat_type") or item.get("stride"), 80)
            if not kind:
                continue
            component = _text(item.get("Component") or item.get("component"), 80)
            scenario = _prose(item.get("Scenario") or item.get("scenario") or item.get("description"))
            impact = _prose(item.get("Potential Impact") or item.get("impact"))
            detail_parts = [part for part in (scenario, impact, tree_note) if part]
            findings.append(_finding(
                title=f"{kind}: {component or 'recorded component'}",
                kind=kind,
                severity=_text(item.get("severity"), 40) or _STRIDE_SEVERITY.get(kind.lower(), "unspecified"),
                confidence="descriptor",
                detail=" ".join(detail_parts) or None,
                parameters=_parameters([component] if component else []),
                target=_target(item, fallback),
            ))
        return findings


def _stride_rows(payload: dict) -> tuple[list[dict], str]:
    fallback = _target(payload, "unknown")
    rows: list[dict] = []
    model = payload.get("threat_model")
    if isinstance(model, list):
        rows.extend(item for item in model if isinstance(item, dict))
    findings = payload.get("findings")
    if isinstance(findings, list):
        for finding in findings:
            if not isinstance(finding, dict) or not isinstance(finding.get("threats"), list):
                continue
            for threat in finding["threats"]:
                if not isinstance(threat, dict):
                    continue
                copied = dict(threat)
                subsystem = finding.get("subsystem")
                if "Component" not in copied and isinstance(subsystem, str):
                    copied["Component"] = subsystem
                rows.append(copied)
    cross = payload.get("cross_cutting_threats")
    if isinstance(cross, list):
        rows.extend(item for item in cross if isinstance(item, dict))
    return rows, fallback


def _tree_note(tree: object) -> str | None:
    if not isinstance(tree, dict):
        return None
    nodes = tree.get("nodes")
    if not isinstance(nodes, list):
        return None
    count = sum(_node_count(node) for node in nodes)
    if count <= 0:
        return None
    return f"An attack tree with {count} nodes was attached and was not executed."


def _node_count(node: object) -> int:
    if not isinstance(node, dict):
        return 0
    children = node.get("children")
    total = 1
    if isinstance(children, list):
        total += sum(_node_count(child) for child in children)
    return total
