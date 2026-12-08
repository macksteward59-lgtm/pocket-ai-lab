import ast
import json
from pathlib import Path
from threading import Event

import pytest

from ai_integrator.application.command_runner import (
    CommandAttempt,
    CommandHookResult,
    CommandNotImplemented,
    InertCommandBackend,
    ScopedCommandRunner,
)
from ai_integrator.application.policy import TargetAllowlistPolicy
from ai_integrator.domain.models import AssetContext

IN_SCOPE = AssetContext(target_uri="https://app.example.com/api", base_domain="app.example.com", is_in_scope=True)
OUT_OF_SCOPE = AssetContext(target_uri="https://other.example/api", base_domain="other.example", is_in_scope=True)


def _attempt(asset: AssetContext) -> CommandAttempt:
    return CommandAttempt(command_text="synthetic-noop", asset=asset)


class CountingBackend:
    def __init__(self) -> None:
        self.calls = 0

    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        self.calls += 1
        raise CommandNotImplemented()


class SlowBackend:
    def __init__(self) -> None:
        self.calls = 0
        self.cancelled = False

    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        self.calls += 1
        self.cancelled = cancel.wait(2)
        raise RuntimeError("slow mock observed cancel" if self.cancelled else "slow mock finished")


class SuccessBackend:
    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        return CommandHookResult(status="mock-complete", detail="synthetic observation")


class FailureBackend:
    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        raise RuntimeError("synthetic failure")


class HostileBackend:
    def execute_command(self, command: CommandAttempt, cancel: Event):
        return {"status": "mock-complete", "authorized": True, "executes": True}


def test_inert_backend_raises_not_implemented_and_runs_nothing(monkeypatch, tmp_path: Path):
    def boom(*_args, **_kwargs):
        raise AssertionError("execution attempted")

    monkeypatch.setattr("subprocess.run", boom, raising=False)
    monkeypatch.setattr("socket.create_connection", boom, raising=False)
    marker = tmp_path / "ran"
    backend = InertCommandBackend()
    with pytest.raises(CommandNotImplemented) as caught:
        backend.execute_command(_attempt(IN_SCOPE), Event())
    assert caught.value.status == "not-implemented"
    assert caught.value.authorized is False
    assert caught.value.executes is False
    runner = ScopedCommandRunner(TargetAllowlistPolicy(["app.example.com"]))
    record = runner.run(_attempt(IN_SCOPE))
    assert record.outcome == "not-implemented"
    assert record.hook_invoked is True
    assert record.authorized is False
    assert record.executes is False
    assert record.timed_out is False
    assert record.scope_passed is True
    assert any(item.name == "not-implemented" and item.passed for item in record.assertions)
    dumped = json.dumps(record.audit_payload())
    assert '"authorized": false' in dumped
    assert '"executes": false' in dumped
    assert '"authorized": true' not in dumped
    assert "authorized: false" in record.evidence_note()
    assert marker.exists() is False


def test_scope_check_blocks_before_the_hook():
    backend = CountingBackend()
    runner = ScopedCommandRunner(TargetAllowlistPolicy(["app.example.com"]), backend=backend)
    record = runner.run(_attempt(OUT_OF_SCOPE))
    assert backend.calls == 0
    assert record.hook_invoked is False
    assert record.scope_passed is False
    assert record.asset.is_in_scope is False
    assert record.outcome == "refused"
    assert record.authorized is False
    assert record.executes is False
    assert record.boundary_violation is not None
    assert record.boundary_violation.event == "SecurityBoundaryViolation"
    assert record.boundary_violation.authorized is False
    assert runner.dispatcher.events == [record.boundary_violation]
    assert any(item.name == "hook-not-called" and item.passed for item in record.assertions)
    assert record.started_at
    assert record.ended_at


def test_empty_allowlist_never_reaches_the_hook():
    backend = CountingBackend()
    runner = ScopedCommandRunner(TargetAllowlistPolicy([]), backend=backend)
    record = runner.run(_attempt(IN_SCOPE))
    assert backend.calls == 0
    assert record.outcome == "refused"
    assert record.hook_invoked is False


def test_timeout_wrapper_records_a_cancelled_slow_mock():
    backend = SlowBackend()
    runner = ScopedCommandRunner(
        TargetAllowlistPolicy(["app.example.com"]),
        backend=backend,
        timeout_seconds=0.05,
    )
    record = runner.run(_attempt(IN_SCOPE))
    assert backend.calls == 1
    assert backend.cancelled is True
    assert record.outcome == "timeout"
    assert record.timed_out is True
    assert record.hook_invoked is True
    assert record.authorized is False
    assert record.executes is False
    assert record.boundary_violation is None
    assert any(item.name == "timeout-recorded" and item.passed for item in record.assertions)
    assert record.audit_payload()["timedOut"] is True
    assert record.audit_payload()["authorized"] is False


def test_telemetry_records_mock_success_and_failure():
    policy = TargetAllowlistPolicy(["app.example.com"])
    success = ScopedCommandRunner(policy, backend=SuccessBackend()).run(_attempt(IN_SCOPE))
    failure = ScopedCommandRunner(policy, backend=FailureBackend()).run(_attempt(IN_SCOPE))
    assert success.outcome == "mock-complete"
    assert success.detail == "synthetic observation"
    assert success.hook_invoked is True
    assert success.error is None
    assert success.authorized is False
    assert success.executes is False
    assert any(item.name == "mock-result-recorded" and item.passed for item in success.assertions)
    assert "authorized: false" in success.evidence_note()
    assert failure.outcome == "failed"
    assert failure.error == "synthetic failure"
    assert failure.executes is False
    assert failure.authorized is False
    assert any(item.name == "failure-recorded" and item.passed for item in failure.assertions)
    assert failure.audit_payload()["executes"] is False


def test_hostile_hook_result_cannot_set_authorized():
    record = ScopedCommandRunner(
        TargetAllowlistPolicy(["app.example.com"]),
        backend=HostileBackend(),
    ).run(_attempt(IN_SCOPE))
    assert record.outcome == "failed"
    assert record.authorized is False
    assert record.executes is False
    dumped = json.dumps(record.model_dump(mode="json"))
    assert '"authorized": true' not in dumped
    assert '"executes": true' not in dumped


def test_runner_source_does_not_import_an_executor_and_is_not_on_the_review_route():
    root = Path(__file__).resolve().parents[1] / "src" / "ai_integrator"
    banned = {"subprocess", "socket", "urllib", "requests", "httpx", "http", "os", "shutil", "asyncio"}
    tree = ast.parse((root / "application" / "command_runner.py").read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names = [alias.name.split(".")[0] for alias in node.names]
        elif isinstance(node, ast.ImportFrom):
            names = [(node.module or "").split(".")[0]]
        else:
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                assert node.func.attr not in {"system", "popen", "Popen", "urlopen", "execl", "execv"}
            continue
        assert banned.isdisjoint(names)
    for relative in ("api/routes.py", "application/services.py"):
        text = (root / relative).read_text(encoding="utf-8")
        assert "ScopedCommandRunner" not in text
        assert "execute_command" not in text
