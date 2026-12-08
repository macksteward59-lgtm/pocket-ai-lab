# Security review socket

Scanner exports and engine output files are parsed into review findings. `authorized` stays false, and `requires_human_approval` stays true. Parsers do not contact targets.

## Execute-side seam

`ExploitExecutionProvider` describes how a scoped review package would be handed to an executor that this repository does not contain. `NullExploitExecutionProvider` (also called `NotImplementedExploitExecutionProvider`) is the only implementation shipped here.

The inert provider returns a not-implemented result, or rejects the handoff, and leaves `authorized` false. It does not launch ARTEX, PentestGPT, ExploitGym, or any other tool. A real executor must be supplied externally with a human-authorization grant. This repository does not include that executor and does not call the socket from the review pipeline.

## Command runner

`ScopedCommandRunner` (`services/ai-integrator-automator`) checks `TargetAllowlistPolicy` before it calls `execute_command`. Out-of-scope attempts are refused, a boundary violation is recorded, and the hook is not called. The only backend shipped here is `InertCommandBackend`, which raises `CommandNotImplemented` and runs nothing. A real execution backend is not included and must be supplied externally behind the `execute_command` hook with a human-authorization grant. `authorized` stays false.
