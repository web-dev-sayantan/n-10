import { Context, Effect, Layer, Stream } from "effect"
import type { OrchestratorError } from "../domain/errors.js"
import type { OrchestratorEvent, TokenUsage } from "../domain/events.js"
import type { TurnRequest, TurnResult } from "../domain/turn.js"
import { HarnessRegistry } from "../ports/harness.js"

/**
 * Headless orchestration service — the "number ten" playmaker.
 *
 * Notice what this file does NOT know:
 *   - Nothing about Codex CLI flags or JSONL wire formats
 *   - Nothing about `stdin`, `stdout`, `readline`, HTTP, or WebSockets
 *   - Nothing about `node:child_process`
 *
 * Today it routes turns to `HarnessRegistry` and reduces `OrchestratorEvent`
 * streams into `TurnResult`s. Future steps plug persistence (SQLite event log),
 * git worktrees, and multi-agent delegation cleanly into this boundary.
 */
export class Orchestrator extends Context.Service<
  Orchestrator,
  {
    readonly listHarnesses: Effect.Effect<ReadonlyArray<string>>
    readonly streamTurn: (
      request: TurnRequest
    ) => Stream.Stream<OrchestratorEvent, OrchestratorError>
    readonly runTurn: (
      request: TurnRequest,
      onEvent?: (event: OrchestratorEvent) => Effect.Effect<void>
    ) => Effect.Effect<TurnResult, OrchestratorError>
  }
>()("number-ten/core/Orchestrator") {
  static readonly layer: Layer.Layer<Orchestrator, never, HarnessRegistry> =
    Layer.effect(
      Orchestrator,
      Effect.gen(function*() {
        const registry = yield* HarnessRegistry

        const streamTurn = (
          request: TurnRequest
        ): Stream.Stream<OrchestratorEvent, OrchestratorError> =>
          Stream.unwrap(
            Effect.gen(function*() {
              const adapter = yield* registry.get(request.harnessId)
              return adapter.runTurn(request)
            })
          )

        const runTurn = Effect.fn("Orchestrator.runTurn")(function*(
          request: TurnRequest,
          onEvent?: (event: OrchestratorEvent) => Effect.Effect<void>
        ): Effect.fn.Return<TurnResult, OrchestratorError> {
          const adapter = yield* registry.get(request.harnessId)

          const events: Array<OrchestratorEvent> = []
          let harnessThreadId: string | undefined = request.harnessThreadId
          let finalMessage: string | undefined
          let usage: TokenUsage | undefined

          yield* adapter.runTurn(request).pipe(
            Stream.runForEach((event) =>
              Effect.gen(function*() {
                events.push(event)

                switch (event._tag) {
                  case "ThreadStarted":
                    harnessThreadId = event.harnessThreadId
                    break
                  case "AgentMessage":
                    finalMessage = event.text
                    break
                  case "TurnCompleted":
                    if (event.usage !== undefined) {
                      usage = event.usage
                    }
                    break
                }

                if (onEvent) {
                  yield* onEvent(event)
                }
              })
            )
          )

          return {
            harness: adapter.id,
            ...(harnessThreadId !== undefined ? { harnessThreadId } : {}),
            ...(finalMessage !== undefined ? { finalMessage } : {}),
            ...(usage !== undefined ? { usage } : {}),
            events
          }
        })

        return Orchestrator.of({
          listHarnesses: registry.list,
          streamTurn,
          runTurn
        })
      })
    )
}
