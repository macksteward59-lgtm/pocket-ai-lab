"""Scoped command runner with an inert execute_command hook.

The allowlist is checked before the hook. The shipped backend raises
CommandNotImplemented and runs nothing. A real backend is not included and
must be supplied externally behind execute_command with a human-authorization
grant. This module does not spawn a process, open a socket, or launch an engine.
authorized stays false.
"""

from datetime import datetime, timezone
from threading import Event, Thread
from typing import Literal, Protocol
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field

from ai_integrator.adapters.message_dispatcher import InProcessMessageDispatcher
from ai_integrator.application.policy import SecurityBoundaryViolationEvent, TargetAllowlistPolicy
from ai_integrator.domain.models import AssetContext

_CANCEL_GRACE_SECONDS = 0.25
_OUTCOMES = ("refused", "not-implemented", "timeout", "mock-complete", "failed")


class CommandNotImplemented(Exception):
    """Raised by the shipped hook. Nothing was run."""

    status = "not-implemented"
    authorized = False
    executes = False

    def __init__(self) -> None:
        super().__init__(
            "execute_command is not implemented. A real backend must be supplied "
            "externally with a human-authorization grant."
        )


class CommandAttempt(BaseModel):
    model_config = ConfigDict(extra="forbid")

    command_text: str = Field(min_length=1, max_length=200)
    asset: AssetContext
    authorized: Literal[False] = False


class CommandHookResult(BaseModel):
    """Text a test double may return. The runner does not treat it as authority to run."""

    model_config = ConfigDict(extra="forbid")

    status: Literal["not-implemented", "mock-complete", "mock-failed"]
    detail: str = Field(min_length=1, max_length=300)
    authorized: Literal[False] = False
    executes: Literal[False] = False


class CommandBackend(Protocol):
    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        """Single extension point. The shipped implementation runs nothing."""


class InertCommandBackend:
    """Default backend. execute_command raises and does not interpret command_text."""

    def execute_command(self, command: CommandAttempt, cancel: Event) -> CommandHookResult:
        del command, cancel
        raise CommandNotImplemented()


class VerificationAssertion(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=80)
    passed: bool
    detail: str = Field(min_length=1, max_length=300)
    authorized: Literal[False] = False
    executes: Literal[False] = False


class AttemptTelemetry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    attempt_id: UUID
    command_text: str = Field(min_length=1, max_length=200)
    asset: AssetContext
    scope_passed: bool
    started_at: str
    ended_at: str
    timeout_seconds: float
    timed_out: bool
    hook_invoked: bool
    outcome: Literal["refused", "not-implemented", "timeout", "mock-complete", "failed"]
    error: str | None = Field(default=None, max_length=300)
    detail: str | None = Field(default=None, max_length=300)
    assertions: list[VerificationAssertion]
    boundary_violation: SecurityBoundaryViolationEvent | None = None
    authorized: Literal[False] = False
    executes: Literal[False] = False

    def audit_payload(self) -> dict:
        """Record the existing audit tail can store. authorized stays false."""
        return {
            "kind": "command-attempt",
            "attemptId": str(self.attempt_id),
            "outcome": self.outcome,
            "scopePassed": self.scope_passed,
            "timedOut": self.timed_out,
            "hookInvoked": self.hook_invoked,
            "error": self.error,
            "assertions": [{"name": item.name, "passed": item.passed} for item in self.assertions],
            "authorized": False,
            "executes": False,
        }

    def evidence_note(self) -> str:
        """Advisory text for the evidence tail. This note is not an authorization."""
        lines = [
            "authorized: false",
            "executes: false",
            f"outcome: {self.outcome}",
            f"scopePassed: {str(self.scope_passed).lower()}",
        ]
        lines.extend(f"assertion {item.name}: {'passed' if item.passed else 'failed'}" for item in self.assertions)
        return "\n".join(lines)


class ScopedCommandRunner:
    """Check scope, then call the injected hook under a timeout. The default hook is inert."""

    def __init__(
        self,
        policy: TargetAllowlistPolicy,
        backend: CommandBackend | None = None,
        timeout_seconds: float = 1.0,
        dispatcher: InProcessMessageDispatcher | None = None,
    ) -> None:
        if not 0 < timeout_seconds <= 30:
            raise ValueError("timeout_seconds must be greater than 0 and at most 30")
        self.policy = policy
        self.backend = backend if backend is not None else InertCommandBackend()
        self.timeout_seconds = timeout_seconds
        self.dispatcher = dispatcher or InProcessMessageDispatcher()
        self.attempts: list[AttemptTelemetry] = []

    def run(self, attempt: CommandAttempt) -> AttemptTelemetry:
        started = _now()
        scoped, violation = self.policy.apply(attempt.asset.model_copy(update={"is_in_scope": False}))
        if scoped.is_in_scope is not True:
            event = violation or SecurityBoundaryViolationEvent(
                reason="Target is outside the operator allowlist",
                asset=scoped,
            )
            published = self.dispatcher.publish(event)
            record = self._record(
                attempt=attempt,
                asset=scoped,
                scope_passed=False,
                started=started,
                timed_out=False,
                hook_invoked=False,
                outcome="refused",
                error=published.reason,
                detail=None,
                violation=published,
            )
            self.attempts.append(record)
            return record
        return self._invoke(attempt, scoped, started)

    def _invoke(self, attempt: CommandAttempt, asset: AssetContext, started: str) -> AttemptTelemetry:
        cancel: Event = Event()
        box: dict[str, object] = {}

        def invoke() -> None:
            try:
                box["result"] = self.backend.execute_command(attempt, cancel)
            except Exception as exc:
                box["error"] = exc

        worker = Thread(target=invoke, name="validation-command-hook", daemon=True)
        worker.start()
        worker.join(self.timeout_seconds)
        if worker.is_alive():
            cancel.set()
            worker.join(_CANCEL_GRACE_SECONDS)
            record = self._record(
                attempt=attempt,
                asset=asset,
                scope_passed=True,
                started=started,
                timed_out=True,
                hook_invoked=True,
                outcome="timeout",
                error="execute_command exceeded the timeout and was cancelled",
                detail=None,
                violation=None,
            )
            self.attempts.append(record)
            return record
        outcome, error, detail = _classify(box.get("result"), box.get("error"))
        record = self._record(
            attempt=attempt,
            asset=asset,
            scope_passed=True,
            started=started,
            timed_out=False,
            hook_invoked=True,
            outcome=outcome,
            error=error,
            detail=detail,
            violation=None,
        )
        self.attempts.append(record)
        return record

    def _record(
        self,
        *,
        attempt: CommandAttempt,
        asset: AssetContext,
        scope_passed: bool,
        started: str,
        timed_out: bool,
        hook_invoked: bool,
        outcome: str,
        error: str | None,
        detail: str | None,
        violation: SecurityBoundaryViolationEvent | None,
    ) -> AttemptTelemetry:
        if outcome not in _OUTCOMES:
            outcome = "failed"
        record = AttemptTelemetry(
            attempt_id=uuid4(),
            command_text=attempt.command_text,
            asset=asset,
            scope_passed=scope_passed,
            started_at=started,
            ended_at=_now(),
            timeout_seconds=self.timeout_seconds,
            timed_out=timed_out,
            hook_invoked=hook_invoked,
            outcome=outcome,  # type: ignore[arg-type]
            error=_clip(error),
            detail=_clip(detail),
            assertions=[],
            boundary_violation=violation,
        )
        record.assertions = _assertions(record)
        return record


def _classify(result: object, error: object) -> tuple[str, str | None, str | None]:
    if isinstance(error, CommandNotImplemented):
        return "not-implemented", str(error), None
    if error is not None:
        return "failed", str(error), None
    if isinstance(result, CommandHookResult):
        if result.status == "mock-complete":
            return "mock-complete", None, result.detail
        if result.status == "not-implemented":
            return "not-implemented", result.detail, None
        return "failed", result.detail, None
    return "failed", "execute_command did not return a command result", None


def _assertions(record: AttemptTelemetry) -> list[VerificationAssertion]:
    items = [
        VerificationAssertion(
            name="authorized-false",
            passed=record.authorized is False,
            detail="authorized stays false",
        ),
        VerificationAssertion(
            name="executes-false",
            passed=record.executes is False,
            detail="executes stays false",
        ),
    ]
    if record.outcome == "refused":
        items.append(VerificationAssertion(
            name="hook-not-called",
            passed=record.hook_invoked is False and record.scope_passed is False,
            detail="out-of-scope attempts do not reach execute_command",
        ))
    elif record.outcome == "timeout":
        items.append(VerificationAssertion(
            name="timeout-recorded",
            passed=record.timed_out is True and record.hook_invoked is True,
            detail="the hook was cancelled after the timeout",
        ))
    elif record.outcome == "not-implemented":
        items.append(VerificationAssertion(
            name="not-implemented",
            passed=bool(record.error) and record.executes is False,
            detail="the hook reported that it is not implemented",
        ))
    elif record.outcome == "mock-complete":
        items.append(VerificationAssertion(
            name="mock-result-recorded",
            passed=record.detail is not None and record.executes is False,
            detail="a mock result was recorded and was not executed",
        ))
    else:
        items.append(VerificationAssertion(
            name="failure-recorded",
            passed=record.error is not None and record.executes is False,
            detail="the hook failure was recorded and was not executed",
        ))
    return items


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _clip(value: str | None) -> str | None:
    if value is None:
        return None
    text = " ".join(value.split())
    if not text:
        return None
    return text[:300]
