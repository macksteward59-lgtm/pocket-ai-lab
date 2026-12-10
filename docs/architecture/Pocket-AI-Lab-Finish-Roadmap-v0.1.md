# Pocket AI Lab — finish roadmap (v0.1)

A grounded map of what this project is and the ordered path to a finished
product, reconciling the repo with the owner-supplied donor inventory
(`pocket_ai_lab_donor_inventory_2026-11-21.csv`, 65 entries) and the governance
gates. This is a planning artifact; it authorizes nothing and changes no trust
boundary.

## What the project is (three planes — do not conflate)
1. **Product runtime.** An offline-first, **native-iPhone-first** multi-agent
   intelligence app with five user modes (Collaborative, Security Analyst,
   Engineering, Learning, Independent Review), a model picker with honest
   readiness, teachable workflows, memory, and accessibility. Website, iOS, and
   desktop surfaces share **one Supabase backend + login**; desktop/iOS keep an
   offline option. Cloudflare hosts the website frontend (`cloudflare/website/`).
2. **Governed security research.** The ExploitGym + STRIDE/PentestGPT/ARTEX
   lineage is one *governed, defensive, human-gated* part — planning and evidence
   interpretation, never autonomous exploitation. Every consequential step routes
   through APEX / the human-approval gate. (See the offensive-research engine and
   `HumanApprovalBroker` already in `packages/intelligence/security/`.)
3. **Experimental representation.** Internal model-exchange experiments are
   quarantined; not an authority channel.

The separate **Alien Cybersecurity Research Runtime** is a private, *defensive-
only* project (its own master memory: "no target interaction, offensive action…
keep Pocket AI Lab and Alien memories separate; integration requires owner review
and explicit approval"). It is a **donor/reference**, not something to merge
wholesale.

## Donor inventory summary (owner-supplied, 65 entries)
Dispositions are conservative: *reuse/review* core contracts, *pilot/evaluate*
most tools, *research only* for heavier infra, with web/network tools gated to
owned or permitted scope.
- **P0 (core/now):** reuse Pocket AI Lab source; `tree-sitter` (native static
  analysis); `Semgrep` + `Hypothesis` (host CI/fuzz); reconcile ProofHunt PR#139 /
  scope-manifest PR#183 / artifact-quarantine PR#1x; `SQLite FTS5/BM25` (native
  knowledge); `llama.cpp` (validate); MCP spec (constrain tool adapters).
- **P1:** ast-grep/CodeQL/Joern (static, license-gated), Schemathesis/GraphQL
  Inspector (owned fixtures), Playwright, Atheris, OWASP Juice Shop/crAPI +
  CyberGym/Inspect (benchmarks), Z3/TLA+ (formal), LangGraph/Temporal/Agent
  Framework (adapters benchmarked against East — not replacing it), LiteLLM/MLX/
  Apple Core AI (serving), sqlite-vec/USearch (vector memory), OpenTelemetry, SLSA.
- **P2/P3:** policy engines, sandboxes, experimental languages/models, guards
  (Llama Guard *advisory only*; hallucination guard *not sole judge*) — research
  or conditional.

**Out of inventory / flagged:** `heretic` (supplied as an archive) does not appear
in the donor inventory and reads as a model-guardrail-removal tool, which is
inconsistent with this project's defensive, governed boundaries. Not integrated;
needs an explicit owner purpose before any consideration.

## Where the repo stands
- **Solid:** multi-agent TS foundation, deliberation, memory, llama.cpp adapter,
  consumer web/PWA shell, security division + offensive-research planner +
  human-approval gate, governance-as-review sidecar.
- **New (this work):** Supabase memory backend + shared Supabase auth (one login
  across surfaces), offline-first, APEX-boundary-safe.
- **Incomplete / gated:** East/APEX runtime integration; APEX trust/RLS/receipt
  (source-gated on RLS v3.12); native iOS on-device inference (needs physical
  Apple device + signing); production deploy/auth/telemetry/release; ~20 draft PRs.

## Ordered finish path
1. **Unblock CI** — pin `@elaraai/east` to an installable version (repo-wide 404).
2. **Shared backend/login** — wire the Supabase login UI into web; derive memory
   `owner` from the session; verify end-to-end (needs owner Supabase keys).
3. **Reconcile offensive-security PRs** — one canonical design across #309 and
   #307/#308/#289/#291 (submodules vs in-tree planner).
4. **P0 donor pilots** — tree-sitter static analysis, Semgrep host CI, SQLite
   FTS5/BM25 memory search, behind existing interfaces, offline-first.
5. **East/APEX runtime** — only after the **RLS v3.12 source** is recovered
   verbatim (hard gate; no reconstruction).
6. **Native iOS inference** — owner-gated on Apple hardware/signing.
7. **Deploy/release** — Cloudflare website + Supabase, SLSA controls.

## Hard gates (owner-only)
- RLS v3.12 primary source before any APEX authorization/DB policy.
- Supabase project credentials; Apple developer account + physical device;
  production deployment; model/provider authorization and budget.
- Any `heretic`-style guardrail-removal integration — declined pending explicit,
  legitimate owner justification.
