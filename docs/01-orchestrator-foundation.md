# 01 — Orchestrator Foundation (Effect-First + Codex Adapter)

`number-ten` is a coding-agent **orchestrator** named after football's #10 playmaker: it doesn't try to play every position itself — it controls the tempo, routes the ball to specialist harnesses (Codex today; Claude Code, ACP, and others next), and keeps the whole match coherent.

---

## 1. Why an Orchestrator (Instead of Another Harness)

Building a coding harness from scratch (tool schemas, bash sandboxing, prompt caching, compaction, provider auth) is a great way to learn how LLM loops work — and once you understand that inner loop, the harder and higher-leverage engineering problem moves **one layer up**:

- Official harnesses (Codex, Claude Code, Gemini/ACP) already invest heavily in model-specific tool loops, sandboxing, and auth.
- What's missing is a **control plane** above them: a single headless runtime that can supervise different harnesses, normalize their event streams, manage git worktrees, persist threads durably, serve a local UI/daemon, and delegate tasks across harnesses.

---

## 2. Architecture at a Glance

```mermaid
flowchart LR
    CLI["src/cli.ts\n(Thin terminal client;\nfuture HTTP/WS daemon)"]
    ORCH["src/core/orchestrator.ts\nOrchestrator service\n(headless playmaker)"]
    REG["src/ports/harness.ts\nHarnessRegistry\n(pluggable port)"]
    CODEX["src/adapters/codex/adapter.ts\nCodexHarness"]
    PROTO["src/adapters/codex/protocol.ts\nPure args + Schema decoder"]
    SPAWN["effect/process\nChildProcessSpawner"]
    BIN["codex exec --json\n(OS subprocess)"]

    CLI --> ORCH
    ORCH --> REG
    REG --> CODEX
    CODEX --> PROTO
    CODEX --> SPAWN
    SPAWN --> BIN
```

### The Core Boundary Rule

Every module above `src/adapters/` knows **zero** Codex-specific details:
- `src/domain/` defines canonical, harness-agnostic models (`TurnRequest`, `TurnResult`, `OrchestratorEvent`, typed errors).
- `src/ports/harness.ts` defines the single contract every harness must satisfy:
  ```ts
  interface HarnessAdapter {
    readonly id: string
    readonly runTurn: (request: TurnRequest) => Stream.Stream<OrchestratorEvent, HarnessError>
  }
  ```
- `src/core/orchestrator.ts` depends **only** on `HarnessRegistry`. It has no `readline`, `process.stdin`, HTTP, or `node:child_process` imports.
- `src/adapters/codex/` is the only folder that knows Codex CLI flags or JSONL wire formats.

---

## 3. Why Effect-TS (Plain-English Guide to Every Piece We Used)

If you're learning Effect as you build `number-ten`, every Effect concept in Step 01 maps to one concrete job in this codebase:

| Effect Concept | Plain-English Meaning | Where You Can See It in `number-ten` |
| --- | --- | --- |
| **`Effect<A, E, R>`** | A blueprint of work that produces `A`, can fail with typed error `E`, and needs services `R` to run. Nothing executes until the edge (`cli.ts` / `verify.ts`). | `Orchestrator.runTurn` in `src/core/orchestrator.ts` |
| **`Schema` & `Schema.TaggedError`** | One definition gives you TypeScript types *and* runtime validation + typed error classes you can match by `_tag` instead of brittle `err.name` string checks. | `src/domain/errors.ts`, `src/domain/events.ts`, `src/adapters/codex/protocol.ts` |
| **`Context.Service`** | An interface token for a dependency (like `Orchestrator`, `HarnessRegistry`, or `ChildProcessSpawner`). Code asks for the interface, not a concrete class. | `src/ports/harness.ts`, `src/core/orchestrator.ts` |
| **`Context.Reference`** | A service with a built-in default value — great for optional config overrides like `CodexConfig`. | `src/adapters/codex/adapter.ts` |
| **`Layer`** | A recipe that constructs a service and wires its dependencies. In production we plug in `NodeServices.layer`; in tests we plug in a fake `ChildProcessSpawner` layer with zero OS processes. | `AppLayer` in `src/cli.ts`, `makeFakeSpawnerLayer` in `src/verify.ts` |
| **`Stream`** | A pull-based, async sequence of events over time (with built-in UTF-8 decoding, line splitting, and backpressure). | `CodexHarness.runTurn` in `src/adapters/codex/adapter.ts` |
| **`Scope`** | A lifetime box for resources. Spawning Codex inside `Stream.unwrap` ties the child process to the stream's `Scope`: when the stream ends, fails, or gets interrupted (`Ctrl-C`), Effect automatically kills the child process. | `spawner.spawn(command)` + `Effect.forkScoped` in `src/adapters/codex/adapter.ts` |
| **`NodeRuntime.runMain`** | The process entrypoint that runs the root Effect and automatically translates `SIGINT` / `SIGTERM` into clean fiber interruption (closing all open `Scope`s before exit). | `src/cli.ts` |

---

## 4. Key Design Decisions & Rationale

### Decision 1: Start with `codex exec --json`, Not `codex app-server`
Codex ships two programmatic interfaces:
1. **`codex exec --json` (and `codex exec resume <thread_id> --json`)** — spawns one process per turn and emits newline-delimited JSON (JSONL) events on stdout.
2. **`codex app-server`** — a long-lived JSON-RPC daemon over stdio/Unix socket/WebSocket supporting mid-turn interactive approval prompts, streaming token deltas, and live steering.

**Why we chose `codex exec --json` for Step 01:**
- Minimal surface area: easy to read end-to-end in one sitting, easy to debug, and zero JSON-RPC handshake/reconnect complexity on Day 1.
- Multi-turn conversations already work cleanly via `thread.started` → `codex exec resume <thread_id> --json`.

**Why this won't force a rewrite later:**
- `Orchestrator` and `cli.ts` only see `HarnessAdapter.runTurn(request) => Stream<OrchestratorEvent, HarnessError>`.
- When we later add a long-lived `CodexAppServerHarness` (for interactive approvals and token-by-token streaming), it slots in as another `HarnessAdapter` `Layer` behind the exact same `HarnessRegistry` port.

### Decision 2: Introduce `HarnessRegistry` Right in Step 01
Even though Step 01 only wraps Codex, introducing `HarnessRegistry` costs ~60 lines and eliminates a whole category of future churn:
- Adding `claude-code`, `codex-app-server`, or `acp` later is a pure addition (register another adapter in the `Layer`), not a refactor of `Orchestrator`, CLI flags, or tests.
- `src/verify.ts` already proves multi-harness routing and `HarnessNotFoundError` handling against two adapters.

### Decision 3: Canonical `OrchestratorEvent` + `RawEvent` Escape Hatch
- **Normalized events** (`ThreadStarted`, `AgentMessage`, `CommandStarted`, `CommandCompleted`, `FileChange`, `TurnCompleted`, `TurnFailed`, etc.) mean future persistence (SQLite event log) and UIs (web/TUI) never branch on harness-specific wire formats.
- **`RawEvent` fallback** means if Codex CLI ships a brand-new event or item type tomorrow, `number-ten` preserves it transparently instead of crashing mid-turn.
- Only genuinely malformed JSON or broken required fields raise `HarnessProtocolError`.

### Decision 4: Deliver Prompts via `stdin` (`-`), Never as Positional CLI Args
`codex exec --json -` reads the prompt from `stdin`. Piping prompt bytes via `ChildProcess.make(..., { stdin: Stream.make(promptBytes) })` prevents three classic CLI bugs:
1. Prompts starting with `-` being parsed as flags.
2. Multiline prompts or shell-quoting edge cases.
3. OS `ARG_MAX` length limits on large prompts.

### Decision 5: Drain `stderr` Concurrently in a Scoped Fiber
Codex prints warnings and diagnostics to `stderr` while streaming JSONL to `stdout`. If a parent process pipes `stderr` without reading it, a verbose subprocess can fill the OS pipe buffer (~64 KB) and **deadlock** before exiting.

In `src/adapters/codex/adapter.ts`, we fork a scoped fiber (`Effect.forkScoped`) that drains `handle.stderr` concurrently (capped to 64 KB). That prevents pipe deadlocks *and* gives us rich stderr diagnostics inside `HarnessProcessError` whenever Codex exits non-zero.

### Decision 6: Depend on `ChildProcessSpawner`, Never `node:child_process`
Because `CodexHarness` asks Effect for `ChildProcessSpawner` instead of importing `node:child_process`, `src/verify.ts` can test real byte-chunk splitting, non-zero exit codes, `turn.failed` events, spawn failures, and mid-turn fiber interruption (`Ctrl-C` / scope cleanup) **100% offline in milliseconds** with zero API calls or real subprocesses.

---

## 5. File Map

| File | Responsibility |
| --- | --- |
| `src/domain/errors.ts` | Typed `Schema.TaggedError` failures (`HarnessNotFoundError`, `HarnessSpawnError`, `HarnessProtocolError`, `HarnessProcessError`, `TurnFailedError`) |
| `src/domain/events.ts` | Canonical, schema-backed `OrchestratorEvent` union + `TokenUsage` |
| `src/domain/turn.ts` | Canonical `TurnRequest`, `TurnResult`, `SandboxMode`, `ApprovalPolicy` |
| `src/ports/harness.ts` | `HarnessAdapter` interface and `HarnessRegistry` service |
| `src/adapters/codex/protocol.ts` | Pure CLI arg builder, Codex JSONL `Schema` decoders, and event normalizer |
| `src/adapters/codex/adapter.ts` | `CodexConfig`, `CodexHarness` service/layer, scoped process + stderr drain |
| `src/core/orchestrator.ts` | Headless `Orchestrator` service (`listHarnesses`, `streamTurn`, `runTurn`) |
| `src/cli.ts` | Thin terminal client (`NodeRuntime.runMain`), one-shot + interactive REPL |
| `src/index.ts` | Public barrel export for library/daemon consumers |
| `src/verify.ts` | Offline verification + fault-injection suite using fake Effect `Layer`s |

---

## 6. How Future Steps Layer On (Zero Re-Architecture)

Each upcoming milestone adds a new Effect service/layer alongside what exists today:

1. **Step 02 — Durable Thread & Event Store (SQLite):** Add a `ThreadStore` service (`Context.Service`) that assigns `number-ten` thread IDs, persists every `OrchestratorEvent` with a monotonic `seq`, and supports `afterSeq` replay and crash recovery — wrapping `Orchestrator` without changing `HarnessAdapter`.
2. **Step 03 — Stateful Harness & Interactive Approvals (`codex app-server`):** Add a long-lived `CodexAppServerHarness` adapter (plus an `ApprovalGate` service) implementing the `HarnessAdapter` port for token-level streaming and human-in-the-loop approvals.
3. **Step 04 — Git Worktree Isolation:** Add a `WorktreeManager` service using `Scope` / `acquireRelease` to provision, diff, and clean up isolated git worktrees per thread.
4. **Step 05 — Local Daemon (HTTP + WebSocket/SSE) & UI:** Expose `Orchestrator` + `ThreadStore` over `@effect/platform` HTTP/WS with `PubSub` fan-out so a web or desktop UI attaches as just another subscriber.
5. **Step 06 — Multi-Harness & Delegation:** Register `ClaudeCodeHarness` (and/or ACP) in `HarnessRegistry` and let one thread delegate subtasks to another harness.
