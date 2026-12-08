# Agent Engineering Guidelines (`number-ten`)

`number-ten` is an Effect-first coding agent orchestrator built from first principles. Before starting any new implementation step, read the architecture docs in `docs/`.

## Mandatory Verification Gate

Before finishing any code change, you **must** run:

```bash
pnpm check
```

(`pnpm check` runs `tsc --noEmit && node --import tsx src/verify.ts`.) Never claim a task is complete while `pnpm check` fails or without adding tests in `src/verify.ts` for new behavior and failure modes.

## Non-Negotiable Architecture Invariants

1. **Headless core & layer boundaries:**
   - `src/domain/`, `src/ports/`, and `src/core/` must remain completely headless (zero `readline`, `process.stdin`/`stdout`, HTTP, or `node:child_process` imports).
   - `src/core/` and `src/cli.ts` must never import harness-specific wire formats or CLI flags from `src/adapters/*` (wiring concrete adapter `Layer`s happens only at the composition root, e.g. `src/cli.ts` or `src/verify.ts`).
2. **Effect-first boundaries:**
   - Model all expected failures with `Schema.TaggedError` in `src/domain/errors.ts`; never rely on brittle `err.name` string checks.
   - Model external capabilities (process spawning, harnesses, future stores/worktrees) as `Context.Service` interfaces wired with `Layer` so every behavior is testable offline without real OS processes or API calls.
   - Bind every long-lived OS resource (child processes, file handles, worktrees, sockets) to an Effect `Scope` so interruption and `SIGTERM` clean up deterministically.
3. **Adversarial & fault-injection testing:**
   - Every new adapter, persistence layer, concurrency boundary, or transport must include fault-injection tests in `src/verify.ts` (spawn failure, malformed wire output, non-zero exit, mid-stream interruption/cancellation — not just happy paths).

## Demo Branch Sequence

This repo maintains a chronological sequence of milestone branches so any stage can be checked out cleanly for demos:

- `step-01-codex-foundation` — Effect-first headless core + Codex CLI adapter + offline verification suite
- `step-02-<slug>`, `step-03-<slug>`, ... — Each subsequent milestone gets its own numbered branch (`step-NN-<slug>`) branching from the previous milestone, with `main` fast-forwarded to the latest completed milestone.

