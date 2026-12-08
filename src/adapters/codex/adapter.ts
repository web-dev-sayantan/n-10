import {
  Context,
  type Duration,
  Effect,
  Fiber,
  Layer,
  Ref,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  HarnessProcessError,
  HarnessSpawnError,
  TurnFailedError,
  type HarnessError
} from "../../domain/errors.js"
import type { OrchestratorEvent } from "../../domain/events.js"
import type { TurnRequest } from "../../domain/turn.js"
import { HarnessRegistry, type HarnessAdapter } from "../../ports/harness.js"
import {
  CODEX_HARNESS_ID,
  buildCodexExecArgs,
  parseCodexJsonlLine
} from "./protocol.js"

const MAX_STDERR_BYTES = 64 * 1024

export interface CodexConfigValue {
  /** Path or name of the Codex binary (defaults to `"codex"` on PATH). */
  readonly binary: string
  /**
   * Grace period after `SIGTERM` before Effect escalates to `SIGKILL` when a
   * turn is cancelled or the parent process shuts down.
   */
  readonly forceKillAfter: Duration.Input
}

/**
 * Optional configuration override for the Codex adapter.
 *
 * Uses `Context.Reference` so callers only need to provide a custom layer when
 * overriding defaults (e.g. pointing at a custom `codex` binary).
 */
export const CodexConfig = Context.Reference<CodexConfigValue>(
  "number-ten/adapters/codex/CodexConfig",
  {
    defaultValue: () => ({
      binary: "codex",
      forceKillAfter: "3 seconds"
    })
  }
)

/**
 * Service wrapping the official Codex CLI (`codex exec --json`).
 *
 * Depends on `ChildProcessSpawner` — NEVER imports `node:child_process`
 * directly — so tests can substitute a fake spawner `Layer` with zero OS
 * processes or API keys.
 */
export class CodexHarness extends Context.Service<
  CodexHarness,
  HarnessAdapter
>()("number-ten/adapters/codex/CodexHarness") {
  static readonly layer: Layer.Layer<
    CodexHarness,
    never,
    ChildProcessSpawner.ChildProcessSpawner
  > = Layer.effect(
    CodexHarness,
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const config = yield* CodexConfig

      const runTurn = (
        request: TurnRequest
      ): Stream.Stream<OrchestratorEvent, HarnessError> =>
        Stream.unwrap(
          Effect.gen(function*() {
            const args = buildCodexExecArgs(request)
            const renderedCommand = [config.binary, ...args].join(" ")
            const promptBytes = new TextEncoder().encode(request.prompt)

            const command = ChildProcess.make(config.binary, [...args], {
              cwd: request.cwd,
              stdin: Stream.make(promptBytes),
              stdout: "pipe",
              stderr: "pipe",
              killSignal: "SIGTERM",
              forceKillAfter: config.forceKillAfter
            })

            // Spawning inside `Stream.unwrap` binds the child process to the
            // stream's `Scope`: if the consumer stops early or gets interrupted
            // (e.g. Ctrl-C / SIGTERM), Effect terminates the child process
            // automatically.
            const handle = yield* spawner.spawn(command).pipe(
              Effect.mapError(
                (cause) =>
                  new HarnessSpawnError({
                    harnessId: CODEX_HARNESS_ID,
                    command: renderedCommand,
                    message: `Failed to spawn Codex process (${renderedCommand}): ${cause.message}`,
                    cause
                  })
              )
            )

            // Drain stderr concurrently in a scoped fiber so a verbose warning
            // from Codex can never fill the OS pipe buffer and deadlock stdout.
            const stderrFiber = yield* handle.stderr.pipe(
              Stream.decodeText(),
              Stream.runFold(
                () => "",
                (acc, chunk) =>
                  acc.length >= MAX_STDERR_BYTES
                    ? acc
                    : (acc + chunk).slice(0, MAX_STDERR_BYTES)
              ),
              Effect.catch(() => Effect.succeed("")),
              Effect.forkScoped
            )

            const turnFailureRef = yield* Ref.make<string | null>(null)

            const eventStream: Stream.Stream<OrchestratorEvent, HarnessError> =
              handle.stdout.pipe(
                Stream.mapError(
                  (cause) =>
                    new HarnessProcessError({
                      harnessId: CODEX_HARNESS_ID,
                      exitCode: null,
                      stderr: "",
                      message: `Error reading Codex stdout: ${cause.message}`
                    })
                ),
                Stream.decodeText(),
                Stream.splitLines,
                Stream.map((line) => line.trim()),
                Stream.filter((line) => line.length > 0),
                Stream.mapEffect((line) => parseCodexJsonlLine(line)),
                Stream.filter(
                  (event): event is OrchestratorEvent => event !== null
                ),
                Stream.tap((event) =>
                  event._tag === "TurnFailed"
                    ? Ref.set(turnFailureRef, event.message)
                    : Effect.void
                )
              )

            const exitCheckStream: Stream.Stream<never, HarnessError> =
              Stream.fromEffectDrain(
                Effect.gen(function*() {
                  const exitStatus = yield* handle.exitStatus.pipe(
                    Effect.mapError(
                      (cause) =>
                        new HarnessProcessError({
                          harnessId: CODEX_HARNESS_ID,
                          exitCode: null,
                          stderr: "",
                          message: `Failed awaiting Codex exit status: ${cause.message}`
                        })
                    )
                  )

                  const stderr = (yield* Fiber.join(stderrFiber)).trim()
                  const structuredFailure = yield* Ref.get(turnFailureRef)

                  if (structuredFailure !== null) {
                    return yield* new TurnFailedError({
                      harnessId: CODEX_HARNESS_ID,
                      message: structuredFailure
                    })
                  }

                  if (exitStatus._tag === "Signaled") {
                    return yield* new HarnessProcessError({
                      harnessId: CODEX_HARNESS_ID,
                      exitCode: null,
                      signal: exitStatus.signal,
                      stderr,
                      message: `Codex terminated by signal ${exitStatus.signal}`
                    })
                  }

                  if (exitStatus.code !== ChildProcessSpawner.ExitCode(0)) {
                    const detail = stderr ? `: ${stderr}` : ""
                    return yield* new HarnessProcessError({
                      harnessId: CODEX_HARNESS_ID,
                      exitCode: Number(exitStatus.code),
                      stderr,
                      message: `Codex exited with code ${exitStatus.code}${detail}`
                    })
                  }
                })
              )

            return Stream.concat(eventStream, exitCheckStream)
          })
        )

      return CodexHarness.of({
        id: CODEX_HARNESS_ID,
        runTurn
      })
    })
  )
}

/**
 * Convenience layer that builds a `HarnessRegistry` pre-loaded with Codex as
 * the default harness.
 */
export const CodexOnlyRegistryLayer: Layer.Layer<
  HarnessRegistry,
  never,
  ChildProcessSpawner.ChildProcessSpawner
> = Layer.effect(
  HarnessRegistry,
  Effect.gen(function*() {
    const codex = yield* CodexHarness
    return HarnessRegistry.make([codex], CODEX_HARNESS_ID)
  })
).pipe(Layer.provide(CodexHarness.layer))
