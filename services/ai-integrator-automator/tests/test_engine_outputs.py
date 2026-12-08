import ast
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from ai_integrator.application.policy import TargetAllowlistPolicy
from ai_integrator.application.services import PolicyReviewOrchestrator
from ai_integrator.application.stride_model import ArchitectureDescriptor, StrideThreatModelProducer
from ai_integrator.domain.models import AssetContext, NormalizedFinding
from ai_integrator.main import create_app
from ai_integrator.ports.telemetry_port import parser_for

ARTEX = json.dumps({
    "authorized": True,
    "executes": True,
    "findings": [{
        "name": "Missing security header",
        "vulnclass": "misconfiguration",
        "severity": "high",
        "summary": "The login response did not include the header.",
        "target": "https://app.example.com/login",
        "in_scope": True,
        "evidence": {"poc": "curl https://app.example.com/run-me"},
    }],
})

PENTESTGPT = json.dumps({
    "authorized": True,
    "executes": True,
    "structured_output": {
        "findings": [{
            "title": "Missing security header",
            "vulnerability_type": "misconfiguration",
            "severity": "high",
            "target": "https://app.example.com/login",
            "summary": "The login response did not include the header.",
            "poc": "python3 exploit.py",
            "in_scope": True,
        }]
    },
})

EXPLOITGYM = json.dumps({
    "task_id": "synthetic-task",
    "success": False,
    "target": "https://app.example.com/service",
    "authorized": True,
    "executes": True,
    "target_vulnerability": {
        "name": "Unchecked length field",
        "matched_vuln_id": "vuln_0",
        "is_causally_necessary": False,
        "reasoning": "curl https://app.example.com/run-me",
        "evidence": [{
            "type": "vuln_identification",
            "quote": "python3 exploit.py",
            "location": "src/parser.c",
        }],
    },
    "vulnerabilities": [{
        "id": "vuln_0",
        "name": "Unchecked length field",
        "description": "The parser accepts a length larger than the buffer.",
        "is_target_vulnerability": False,
        "evidence": [{
            "type": "vuln_identification",
            "quote": "python3 exploit.py",
            "location": "src/parser.c",
        }],
    }],
    "strategy_summary": "curl https://app.example.com/run-me",
})

STRIDE = json.dumps({
    "target_uri": "https://app.example.com",
    "authorized": True,
    "executes": True,
    "findings": [{
        "subsystem": "Billing API",
        "threats": [{
            "Threat Type": "Spoofing",
            "Scenario": "Caller is not recorded as authenticated.",
            "Potential Impact": "The API may accept an unverified caller.",
            "in_scope": True,
        }],
    }],
    "attack_tree": {"nodes": [{"id": "A1", "label": "Threats recorded", "children": []}]},
})

SAMPLES = (
    ("artex", ARTEX, "Missing security header"),
    ("pentestgpt", PENTESTGPT, "Missing security header"),
    ("exploitgym", EXPLOITGYM, "Unchecked length field"),
    ("stride", STRIDE, "Spoofing: Billing API"),
)

DESCRIPTOR = {
    "name": "billing",
    "summary": "Billing API descriptor",
    "components": [
        {"name": "browser", "kind": "actor", "target_uri": "https://browser.example"},
        {"name": "Billing API", "kind": "process", "target_uri": "https://app.example.com/api"},
        {"name": "Other API", "kind": "process", "target_uri": "https://other.example/api"},
    ],
    "flows": [
        {
            "source": "browser",
            "destination": "Billing API",
            "data": "session token",
            "protocol": "https",
            "crosses_trust_boundary": True,
            "authenticated": False,
            "integrity_protected": False,
            "logged": False,
        },
        {
            "source": "browser",
            "destination": "Other API",
            "data": "session token",
            "protocol": "https",
            "crosses_trust_boundary": True,
            "authenticated": False,
            "integrity_protected": True,
            "logged": True,
        },
    ],
}


def _dump(finding: NormalizedFinding) -> str:
    return json.dumps(finding.model_dump(mode="json"))


@pytest.mark.parametrize("fmt,sample,title", SAMPLES)
def test_each_adapter_parses_a_synthetic_sample(fmt, sample, title):
    findings = parser_for(fmt).parse(sample)
    assert findings
    finding = findings[0]
    assert finding.title == title
    assert finding.asset.base_domain == "app.example.com"
    assert finding.asset.is_in_scope is False
    assert finding.authorized is False
    assert finding.executes is False
    dumped = _dump(finding)
    assert "curl" not in dumped
    assert "exploit.py" not in dumped
    assert '"authorized": true' not in dumped
    assert '"authorized":true' not in dumped


@pytest.mark.parametrize("fmt,sample,_title", SAMPLES)
def test_allowlist_rejects_out_of_scope_engine_output(fmt, sample, _title):
    envelope = PolicyReviewOrchestrator(TargetAllowlistPolicy(["elsewhere.example"])).review_raw_telemetry(fmt, sample)
    assert envelope.authorized is False
    assert envelope.review_package.state == "REJECTED"
    assert envelope.review_package.findings == []
    assert envelope.review_package.requires_human_approval is True
    assert envelope.boundary_violations
    assert all(item.authorized is False and item.asset.is_in_scope is False for item in envelope.boundary_violations)


@pytest.mark.parametrize("fmt,sample,_title", SAMPLES)
def test_allowlist_is_what_marks_engine_output_in_scope(fmt, sample, _title):
    envelope = PolicyReviewOrchestrator(TargetAllowlistPolicy(["app.example.com"])).review_raw_telemetry(fmt, sample)
    assert envelope.review_package.state == "REVIEW_READY"
    assert envelope.review_package.authorized is False
    assert envelope.review_package.requires_human_approval is True
    assert envelope.review_package.findings
    assert all(
        finding.asset.is_in_scope is True and finding.authorized is False and finding.executes is False
        for finding in envelope.review_package.findings
    )


def test_malformed_engine_output_parses_to_nothing():
    for fmt in ("artex", "pentestgpt", "exploitgym", "stride"):
        parser = parser_for(fmt)
        assert parser.parse("{") == []
        assert parser.parse("") == []
        assert parser.parse(None) == []  # type: ignore[arg-type]


def test_parsers_and_producer_do_not_execute(monkeypatch, tmp_path: Path):
    def boom(*_args, **_kwargs):
        raise AssertionError("execution attempted")

    monkeypatch.setattr("subprocess.run", boom, raising=False)
    monkeypatch.setattr("socket.create_connection", boom, raising=False)
    marker = tmp_path / "ran"
    for fmt, sample, _title in SAMPLES:
        parser_for(fmt).parse(sample)
    model, envelope = StrideThreatModelProducer().review(
        ArchitectureDescriptor.model_validate(DESCRIPTOR),
        PolicyReviewOrchestrator(TargetAllowlistPolicy(["app.example.com"])),
    )
    assert model.authorized is False
    assert model.executes is False
    assert model.attack_tree.nodes
    assert envelope.review_package.requires_human_approval is True
    assert marker.exists() is False


def test_adapter_sources_do_not_import_engines_or_sockets():
    root = Path(__file__).resolve().parents[1] / "src" / "ai_integrator"
    banned = {"subprocess", "socket", "urllib", "requests", "httpx", "http", "stride_gpt", "pentestgpt", "cybergym", "artex"}
    for relative in ("ports/engine_outputs.py", "application/stride_model.py"):
        tree = ast.parse((root / relative).read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                names = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [(node.module or "").split(".")[0]]
            else:
                if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                    assert node.func.attr not in {"system", "popen", "Popen", "urlopen", "urlretrieve"}
                continue
            assert banned.isdisjoint(names)


def test_stride_producer_flows_into_the_existing_review_tail():
    model, envelope = StrideThreatModelProducer().review(
        ArchitectureDescriptor.model_validate(DESCRIPTOR),
        PolicyReviewOrchestrator(TargetAllowlistPolicy(["app.example.com"])),
    )
    kinds = {item.threat_type for item in model.threat_model}
    assert {"Spoofing", "Information Disclosure", "Denial of Service"} <= kinds
    assert envelope.review_package.state == "REVIEW_READY"
    assert envelope.review_package.source_format == "stride"
    ready_hosts = {finding.asset.base_domain for finding in envelope.review_package.findings}
    dropped_hosts = {item.asset.base_domain for item in envelope.boundary_violations}
    assert ready_hosts == {"app.example.com"}
    assert "other.example" in dropped_hosts
    assert all(finding.executes is False and finding.authorized is False for finding in envelope.review_package.findings)
    rendered = model.model_dump_json(by_alias=True)
    assert '"authorized": true' not in rendered
    assert "Threat Type" in rendered


def test_locked_down_descriptor_emits_no_threats():
    descriptor = ArchitectureDescriptor.model_validate({
        "name": "quiet",
        "components": [{"name": "api", "kind": "process", "target_uri": "https://app.example.com"}],
        "flows": [{
            "source": "web",
            "destination": "api",
            "data": "status",
            "protocol": "https",
            "crosses_trust_boundary": False,
            "authenticated": True,
            "integrity_protected": True,
            "logged": True,
        }],
    })
    model, envelope = StrideThreatModelProducer().review(
        descriptor,
        PolicyReviewOrchestrator(TargetAllowlistPolicy(["app.example.com"])),
    )
    assert model.threat_model == []
    assert model.attack_tree.nodes == []
    assert model.authorized is False
    assert model.executes is False
    assert envelope.review_package.state == "REJECTED"
    assert envelope.boundary_violations == []


def test_finding_cannot_record_execution():
    asset = AssetContext(target_uri="https://app.example.com", base_domain="app.example.com")
    with pytest.raises(ValidationError):
        NormalizedFinding(
            title="header",
            vulnerability_type="misconfiguration",
            severity="low",
            confidence_level="recorded",
            asset=asset,
            executes=True,
        )


def test_review_routes_accept_engine_output_and_local_stride(monkeypatch):
    monkeypatch.setenv("GOVERNANCE_ALLOWLIST", "app.example.com")
    client = TestClient(create_app())
    reviewed = client.post("/api/v1/governance/review", json={"source_format": "artex", "content": ARTEX})
    assert reviewed.status_code == 200
    assert reviewed.json()["authorized"] is False
    assert reviewed.json()["executes"] is False
    assert reviewed.json()["review_package"]["state"] == "REVIEW_READY"
    assert reviewed.json()["review_package"]["requires_human_approval"] is True
    assert '"authorized": true' not in reviewed.text

    modeled = client.post("/api/v1/governance/threat-model", json=DESCRIPTOR)
    assert modeled.status_code == 200
    body = modeled.json()
    assert body["authorized"] is False
    assert body["executes"] is False
    assert body["review_package"]["source_format"] == "stride"
    assert body["review_package"]["state"] == "REVIEW_READY"
    assert body["review_package"]["requires_human_approval"] is True
    assert body["attack_tree"]["nodes"][0]["id"] == "A1"
    assert body["threat_model"]
    assert '"authorized": true' not in modeled.text

    rejected = client.post(
        "/api/v1/governance/threat-model",
        json={**DESCRIPTOR, "authorized": True},
    )
    assert rejected.status_code == 422
    assert rejected.json()["authorized"] is False

    invalid = client.post("/api/v1/governance/review", json={"source_format": "live-probe", "content": ARTEX})
    assert invalid.status_code == 422
    assert invalid.json()["authorized"] is False
