import { Context, Effect, Layer, type Stream } from "effect"
import { HarnessNotFoundError, type HarnessError } from "../domain/errors.js"
import type { OrchestratorEvent } from "../domain/events.js"
import type { TurnRequest } from "../domain/turn.js"

/**
 * The pluggable boundary between `number-ten` and any underlying coding harness.
 *
 * Notice what this interface deliberately hides:
 *   - Whether the harness runs as a one-shot CLI (`codex exec --json`) or a
 *     long-lived JSON-RPC daemon (`codex app-server`, ACP, Claude SDK)
 *   - Wire formats, CLI flags, stderr noise, and child-process cleanup
 *
 * Every adapter simply turns a `TurnRequest` into a scoped `Stream` of
 * normalized `OrchestratorEvent`s with typed `HarnessError` failures.
 */
export interface HarnessAdapter {
  readonly id: string
  readonly runTurn: (
    request: TurnRequest
  ) => Stream.Stream<OrchestratorEvent, HarnessError>
}

/**
 * Service that resolves a harness adapter by id (or falls back to the default).
 *
 * Adding Claude Code, Codex App Server, or ACP in later steps means registering
 * another `HarnessAdapter` into this registry — zero changes to `Orchestrator`
 * or clients.
 */
export class HarnessRegistry extends Context.Service<
  HarnessRegistry,
  {
    readonly defaultHarnessId: string
    readonly list: Effect.Effect<ReadonlyArray<string>>
    readonly get: (
      harnessId?: string
    ) => Effect.Effect<HarnessAdapter, HarnessNotFoundError>
  }
>()("number-ten/ports/HarnessRegistry") {
  static make(
    adapters: ReadonlyArray<HarnessAdapter>,
    defaultHarnessId?: string
  ): HarnessRegistry["Service"] {
    if (adapters.length === 0) {
      throw new Error("HarnessRegistry requires at least one HarnessAdapter.")
    }

    const map = new Map<string, HarnessAdapter>()
    for (const adapter of adapters) {
      if (map.has(adapter.id)) {
        throw new Error(`Duplicate harness id registered: "${adapter.id}"`)
      }
      map.set(adapter.id, adapter)
    }

    const resolvedDefault = defaultHarnessId ?? adapters[0]!.id
    if (!map.has(resolvedDefault)) {
      throw new Error(
        `Default harness "${resolvedDefault}" is not in registered adapters: [${[...map.keys()].join(", ")}]`
      )
    }

    const available = [...map.keys()]

    const get = Effect.fn("HarnessRegistry.get")(function*(harnessId?: string) {
      const targetId = harnessId ?? resolvedDefault
      const adapter = map.get(targetId)
      if (!adapter) {
        return yield* new HarnessNotFoundError({
          harnessId: targetId,
          available
        })
      }
      return adapter
    })

    return HarnessRegistry.of({
      defaultHarnessId: resolvedDefault,
      list: Effect.succeed(available),
      get
    })
  }

  static layerFromAdapters(
    adapters: ReadonlyArray<HarnessAdapter>,
    defaultHarnessId?: string
  ): Layer.Layer<HarnessRegistry> {
    return Layer.succeed(
      HarnessRegistry,
      HarnessRegistry.make(adapters, defaultHarnessId)
    )
  }
}
