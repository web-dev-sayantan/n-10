# number-ten

An **Effect-first** coding agent orchestrator built from first principles — named after football's #10 playmaker who controls the tempo and distributes the ball to specialist players.

Instead of rebuilding a coding harness from scratch, `number-ten` sits **one layer above** official harnesses (starting with **Codex CLI** in Step 01) behind a clean, composable Effect service boundary.

## Quickstart

```bash
pnpm install

# Run TypeScript typechecking + offline verification & fault-injection suite
pnpm check

# One-shot turn via local Codex CLI
pnpm start -- --sandbox read-only --ephemeral "Explain this repository in 3 bullets"

# Emit normalized OrchestratorEvent JSONL (great for piping/scripting)
pnpm start -- --sandbox read-only --ephemeral --json "Reply with pong"

# Interactive multi-turn REPL (automatically resumes the Codex thread across turns)
pnpm start
```

## Documentation

- [01 — Orchestrator Foundation (Effect-First + Codex Adapter)](./docs/01-orchestrator-foundation.md) — Architecture, plain-English guide to every Effect concept used, design rationale, and roadmap.
- [AGENTS.md](./AGENTS.md) — Engineering invariants and mandatory verification gate.
