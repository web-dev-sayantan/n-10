import assert from "node:assert/strict"
import { Deferred, Effect, Exit, Fiber, Layer, PlatformError, Sink, Stream } from "effect"
import { type ChildProcess, ChildProcessSpawner } from "effect/process"
import { CodexOnlyRegistryLayer } from "./adapters/codex/adapter.js"
import {
  CODEX_HARNESS_ID,
  buildCodexExecArgs,
  parseCodexJsonlLine
} from "./adapters/codex/protocol.js"
import { Orchestrator } from "./core/orchestrator.js"
import type { OrchestratorEvent } from "./domain/events.js"
import { HarnessRegistry, type HarnessAdapter } from "./ports/harness.js"

const encoder = new TextEncoder()

interface RecordedSpawn {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly stdinText: string
  scopeClosed: boolean
}

interface FakeProcessSpec {
  readonly stdoutChunks: ReadonlyArray<string>
  readonly stderrChunks?: ReadonlyArray<string>
  readonly exitStatus?: ChildProcessSpawner.ExitStatus
  readonly spawnError?: PlatformError.PlatformError
  /** Optional gate that keeps stdout open until resolved (for interrupt tests). */
  readonly hangAfterChunks?: Deferred.Deferred<void>
}

function makeFakeSpawnerLayer(
  script: (command: ChildProcess.StandardCommand, index: number) => FakeProcessSpec
): {
  readonly layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>
  readonly spawns: Array<RecordedSpawn>
} {
  const spawns: Array<RecordedSpawn> = []

  const service = ChildProcessSpawner.make((cmd) =>
    Effect.gen(function*() {
      if (cmd._tag !== "StandardCommand") {
        return yield* PlatformError.badArgument({
          module: "FakeChildProcessSpawner",
          method: "spawn",
          description: "PipedCommand not supported in fake spawner"
        })
      }

      const index = spawns.length
      const spec = script(cmd, index)

      if (spec.spawnError) {
        return yield* spec.spawnError
      }

      // Read any Stream stdin so we can assert the exact prompt piped to Codex.
      let stdinText = ""
      const stdinOption = cmd.options.stdin
      if (
        stdinOption &&
        typeof stdinOption === "object" &&
        "stream" in stdinOption &&
        typeof stdinOption.stream === "object" &&
        stdinOption.stream !== null
      ) {
        stdinText = yield* stdinOption.stream.pipe(
          Stream.decodeText(),
          Stream.runFold(() => "", (acc, chunk) => acc + chunk)
        )
      } else if (
        stdinOption &&
        typeof stdinOption === "object" &&
        !("stream" in stdinOption)
      ) {
        stdinText = yield* stdinOption.pipe(
          Stream.decodeText(),
          Stream.runFold(() => "", (acc, chunk) => acc + chunk)
        )
      }

      const recorded: RecordedSpawn = {
        command: cmd.command,
        args: cmd.args.map((word) => String(word)),
        cwd: cmd.options.cwd,
        stdinText,
        scopeClosed: false
      }
      spawns.push(recorded)

      // Register a finalizer on the caller's Scope — this mirrors how the real
      // NodeChildProcessSpawner terminates the OS process when the Scope closes.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          recorded.scopeClosed = true
        })
      )

      const baseStdout = Stream.fromIterable(
        spec.stdoutChunks.map((chunk) => encoder.encode(chunk))
      )
      const stdout = spec.hangAfterChunks
        ? Stream.concat(
            baseStdout,
            Stream.fromEffectDrain(Deferred.await(spec.hangAfterChunks))
          )
        : baseStdout

      const stderr = Stream.fromIterable(
        (spec.stderrChunks ?? []).map((chunk) => encoder.encode(chunk))
      )

      const exitStatus: ChildProcessSpawner.ExitStatus = spec.exitStatus ?? {
        _tag: "Exited",
        code: ChildProcessSpawner.ExitCode(0)
      }

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(10_000 + index),
        exitStatus: Effect.succeed(exitStatus),
        exitCode: Effect.succeed(
          exitStatus._tag === "Exited"
            ? exitStatus.code
            : ChildProcessSpawner.ExitCode(137)
        ),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout,
        stderr,
        all: stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void)
      })
    })
  )

  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, service),
    spawns
  }
}

function makeOrchestratorLayer(
  spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>
): Layer.Layer<Orchestrator> {
  return Orchestrator.layer.pipe(
    Layer.provide(CodexOnlyRegistryLayer),
    Layer.provide(spawnerLayer)
  )
}

async function runCase(
  name: string,
  program: Effect.Effect<void, unknown>
): Promise<void> {
  await Effect.runPromise(program)
  console.log(`  PASS  ${name}`)
}

// ---------------------------------------------------------------------------
// 1. Pure protocol: CLI argument builder
// ---------------------------------------------------------------------------

const testBuildCodexExecArgs = Effect.sync(() => {
  const initial = buildCodexExecArgs({
    prompt: "Reply pong",
    cwd: "/tmp/project",
    model: "o3",
    sandbox: "read-only",
    approvalPolicy: "never",
    ephemeral: true,
    skipGitRepoCheck: true
  })

  assert.deepEqual(initial, [
    "exec",
    "--json",
    "-m",
    "o3",
    "-s",
    "read-only",
    "-c",
    'approval_policy="never"',
    "--ephemeral",
    "--skip-git-repo-check",
    "-"
  ])

  const resumed = buildCodexExecArgs({
    prompt: "Follow-up prompt",
    cwd: "/tmp/project",
    harnessThreadId: "01a2568c-cd29-7af2-9dae-dcb2e9e85dac",
    sandbox: "workspace-write"
  })

  assert.deepEqual(resumed, [
    "exec",
    "resume",
    "--json",
    "-c",
    'sandbox_mode="workspace-write"',
    "01a2568c-cd29-7af2-9dae-dcb2e9e85dac",
    "-"
  ])
})

// ---------------------------------------------------------------------------
// 2. Pure protocol: JSONL schema decoding & normalization
// ---------------------------------------------------------------------------

const testParseCodexJsonlLine = Effect.gen(function*() {
  const thread = yield* parseCodexJsonlLine(
    '{"type":"thread.started","thread_id":"thr_123"}'
  )
  assert.deepEqual(thread, {
    _tag: "ThreadStarted",
    harness: CODEX_HARNESS_ID,
    harnessThreadId: "thr_123"
  })

  const cmdStart = yield* parseCodexJsonlLine(
    '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"echo hi","aggregated_output":"","exit_code":null,"status":"in_progress"}}'
  )
  assert.deepEqual(cmdStart, {
    _tag: "CommandStarted",
    harness: CODEX_HARNESS_ID,
    itemId: "item_1",
    command: "echo hi"
  })

  const cmdDone = yield* parseCodexJsonlLine(
    '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"echo hi","aggregated_output":"hi\\n","exit_code":0,"status":"completed"}}'
  )
  assert.deepEqual(cmdDone, {
    _tag: "CommandCompleted",
    harness: CODEX_HARNESS_ID,
    itemId: "item_1",
    command: "echo hi",
    output: "hi\n",
    exitCode: 0,
    status: "completed"
  })

  const fileChange = yield* parseCodexJsonlLine(
    '{"type":"item.completed","item":{"id":"item_2","type":"file_change","changes":[{"path":"src/a.ts","kind":"update"}],"status":"completed"}}'
  )
  assert.deepEqual(fileChange, {
    _tag: "FileChange",
    harness: CODEX_HARNESS_ID,
    itemId: "item_2",
    changes: [{ path: "src/a.ts", kind: "update" }],
    status: "completed"
  })

  const completed = yield* parseCodexJsonlLine(
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":12}}'
  )
  assert.deepEqual(completed, {
    _tag: "TurnCompleted",
    harness: CODEX_HARNESS_ID,
    usage: {
      inputTokens: 100,
      cachedInputTokens: 40,
      outputTokens: 12
    }
  })

  // Forward compatibility: unknown future Codex event becomes `RawEvent` instead of failing.
  const future = yield* parseCodexJsonlLine(
    '{"type":"mcp.progress","percent":50}'
  )
  assert.equal(future?._tag, "RawEvent")
  if (future?._tag === "RawEvent") {
    assert.equal(future.rawType, "mcp.progress")
  }

  // Malformed JSON produces a typed `HarnessProtocolError`.
  const badExit = yield* Effect.exit(parseCodexJsonlLine("{not valid json"))
  assert.equal(Exit.isFailure(badExit), true)
  const badError = yield* parseCodexJsonlLine("{not valid json").pipe(
    Effect.flip
  )
  assert.equal(badError._tag, "HarnessProtocolError")
})

// ---------------------------------------------------------------------------
// 3. End-to-end streaming + multi-turn resume through fake ChildProcessSpawner
// ---------------------------------------------------------------------------

const testCodexStreamingAndResume = Effect.gen(function*() {
  const { layer: spawnerLayer, spawns } = makeFakeSpawnerLayer((_cmd, idx) => {
    if (idx === 0) {
      return {
        // Deliberately split JSONL lines across arbitrary UTF-8 chunk boundaries
        stdoutChunks: [
          '{"type":"thread.started","thread_id":"thr_abc"}\n{"type":"turn.',
          'started"}\n{"type":"item.started","item":{"id":"i1","type":"command_execution","command":"pwd","status":"in_progress"}}\n',
          '{"type":"item.completed","item":{"id":"i1","type":"command_execution","command":"pwd","aggregated_output":"/repo\\n","exit_code":0,"status":"completed"}}\n',
          '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"Done!"}}\n',
          '{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":10}}\n'
        ],
        stderrChunks: ["WARNING: non-interactive approval notice\n"]
      }
    }
    return {
      stdoutChunks: [
        '{"type":"turn.started"}\n',
        '{"type":"item.completed","item":{"id":"i3","type":"agent_message","text":"Second turn answer"}}\n',
        '{"type":"turn.completed","usage":{"input_tokens":80,"output_tokens":15}}\n'
      ]
    }
  })

  const liveEvents: Array<string> = []

  const program = Effect.gen(function*() {
    const orchestrator = yield* Orchestrator

    const turn1 = yield* orchestrator.runTurn(
      {
        prompt: "Check working directory",
        cwd: "/repo",
        sandbox: "read-only"
      },
      (event) =>
        Effect.sync(() => {
          liveEvents.push(event._tag)
        })
    )

    assert.equal(turn1.harness, "codex")
    assert.equal(turn1.harnessThreadId, "thr_abc")
    assert.equal(turn1.finalMessage, "Done!")
    assert.deepEqual(turn1.usage, { inputTokens: 50, outputTokens: 10 })
    assert.deepEqual(liveEvents, [
      "ThreadStarted",
      "TurnStarted",
      "CommandStarted",
      "CommandCompleted",
      "AgentMessage",
      "TurnCompleted"
    ])

    // Turn 2 resumes the thread id returned by Turn 1.
    const turn2 = yield* orchestrator.runTurn({
      prompt: "Now summarize",
      cwd: "/repo",
      harnessThreadId: turn1.harnessThreadId!
    })

    assert.equal(turn2.harnessThreadId, "thr_abc")
    assert.equal(turn2.finalMessage, "Second turn answer")
  }).pipe(Effect.provide(makeOrchestratorLayer(spawnerLayer)))

  yield* program

  assert.equal(spawns.length, 2)
  assert.equal(spawns[0]!.command, "codex")
  assert.equal(spawns[0]!.cwd, "/repo")
  assert.equal(spawns[0]!.stdinText, "Check working directory")
  assert.equal(spawns[0]!.scopeClosed, true)
  assert.equal(spawns[1]!.args[0], "exec")
  assert.equal(spawns[1]!.args[1], "resume")
  assert.equal(spawns[1]!.args.includes("thr_abc"), true)
  assert.equal(spawns[1]!.stdinText, "Now summarize")
  assert.equal(spawns[1]!.scopeClosed, true)
})

// ---------------------------------------------------------------------------
// 4. Fault injection: non-zero exit code captures stderr -> HarnessProcessError
// ---------------------------------------------------------------------------

const testNonZeroExitFailure = Effect.gen(function*() {
  const { layer: spawnerLayer, spawns } = makeFakeSpawnerLayer(() => ({
    stdoutChunks: ['{"type":"turn.started"}\n'],
    stderrChunks: ["fatal: authentication token expired\n"],
    exitStatus: {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(1)
    }
  }))

  const error = yield* Effect.gen(function*() {
    const orchestrator = yield* Orchestrator
    return yield* orchestrator
      .runTurn({ prompt: "hello", cwd: "/repo" })
      .pipe(Effect.flip)
  }).pipe(Effect.provide(makeOrchestratorLayer(spawnerLayer)))

  assert.equal(error._tag, "HarnessProcessError")
  if (error._tag === "HarnessProcessError") {
    assert.equal(error.exitCode, 1)
    assert.match(error.stderr, /authentication token expired/)
  }
  assert.equal(spawns[0]!.scopeClosed, true)
})

// ---------------------------------------------------------------------------
// 5. Fault injection: structured turn.failed -> TurnFailed event + TurnFailedError
// ---------------------------------------------------------------------------

const testStructuredTurnFailure = Effect.gen(function*() {
  const { layer: spawnerLayer } = makeFakeSpawnerLayer(() => ({
    stdoutChunks: [
      '{"type":"turn.started"}\n',
      '{"type":"turn.failed","error":{"message":"Rate limit exceeded"}}\n'
    ],
    exitStatus: {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(1)
    }
  }))

  const seen: Array<OrchestratorEvent> = []

  const error = yield* Effect.gen(function*() {
    const orchestrator = yield* Orchestrator
    return yield* orchestrator
      .runTurn(
        { prompt: "hello", cwd: "/repo" },
        (ev) => Effect.sync(() => { seen.push(ev) })
      )
      .pipe(Effect.flip)
  }).pipe(Effect.provide(makeOrchestratorLayer(spawnerLayer)))

  assert.equal(error._tag, "TurnFailedError")
  if (error._tag === "TurnFailedError") {
    assert.equal(error.message, "Rate limit exceeded")
  }
  assert.equal(
    seen.some((ev) => ev._tag === "TurnFailed" && ev.message === "Rate limit exceeded"),
    true
  )
})

// ---------------------------------------------------------------------------
// 6. Fault injection: spawn error -> HarnessSpawnError
// ---------------------------------------------------------------------------

const testSpawnError = Effect.gen(function*() {
  const { layer: spawnerLayer } = makeFakeSpawnerLayer(() => ({
    stdoutChunks: [],
    spawnError: PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcessSpawner",
      method: "spawn",
      description: "spawn codex ENOENT"
    })
  }))

  const error = yield* Effect.gen(function*() {
    const orchestrator = yield* Orchestrator
    return yield* orchestrator
      .runTurn({ prompt: "hello", cwd: "/repo" })
      .pipe(Effect.flip)
  }).pipe(Effect.provide(makeOrchestratorLayer(spawnerLayer)))

  assert.equal(error._tag, "HarnessSpawnError")
  if (error._tag === "HarnessSpawnError") {
    assert.match(error.message, /ENOENT/)
  }
})

// ---------------------------------------------------------------------------
// 7. Fault injection: fiber interruption closes process scope immediately
// ---------------------------------------------------------------------------

const testInterruptClosesChildScope = Effect.gen(function*() {
  const gate = yield* Deferred.make<void>()
  const firstEventSeen = yield* Deferred.make<void>()

  const { layer: spawnerLayer, spawns } = makeFakeSpawnerLayer(() => ({
    stdoutChunks: ['{"type":"thread.started","thread_id":"thr_hang"}\n'],
    hangAfterChunks: gate
  }))

  const program = Effect.gen(function*() {
    const orchestrator = yield* Orchestrator

    const fiber = yield* orchestrator
      .runTurn(
        { prompt: "long running task", cwd: "/repo" },
        (event) =>
          event._tag === "ThreadStarted"
            ? Deferred.succeed(firstEventSeen, undefined).pipe(Effect.asVoid)
            : Effect.void
      )
      .pipe(Effect.forkDetach)

    // Wait until the child process has spawned and emitted its first event.
    yield* Deferred.await(firstEventSeen)
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0]!.scopeClosed, false)

    // Interrupt the turn fiber (simulating Ctrl-C / cancel / timeout).
    yield* Fiber.interrupt(fiber)

    // Scoped child process finalizer MUST have run automatically.
    assert.equal(spawns[0]!.scopeClosed, true)
  }).pipe(Effect.provide(makeOrchestratorLayer(spawnerLayer)))

  yield* program
})

// ---------------------------------------------------------------------------
// 8. Composability: multi-harness routing via HarnessRegistry
// ---------------------------------------------------------------------------

const testMultiHarnessComposability = Effect.gen(function*() {
  const fakeCodex: HarnessAdapter = {
    id: "codex",
    runTurn: (req) =>
      Stream.fromIterable<OrchestratorEvent>([
        { _tag: "AgentMessage", harness: "codex", itemId: "c1", text: `codex:${req.prompt}` },
        { _tag: "TurnCompleted", harness: "codex" }
      ])
  }

  const fakeClaude: HarnessAdapter = {
    id: "claude-code",
    runTurn: (req) =>
      Stream.fromIterable<OrchestratorEvent>([
        { _tag: "AgentMessage", harness: "claude-code", itemId: "cl1", text: `claude:${req.prompt}` },
        { _tag: "TurnCompleted", harness: "claude-code" }
      ])
  }

  const registryLayer = HarnessRegistry.layerFromAdapters(
    [fakeCodex, fakeClaude],
    "codex"
  )
  const orchestratorLayer = Orchestrator.layer.pipe(
    Layer.provide(registryLayer)
  )

  yield* Effect.gen(function*() {
    const orchestrator = yield* Orchestrator

    const harnesses = yield* orchestrator.listHarnesses
    assert.deepEqual(harnesses, ["codex", "claude-code"])

    // Default routes to Codex
    const defaultResult = yield* orchestrator.runTurn({
      prompt: "hi",
      cwd: "/repo"
    })
    assert.equal(defaultResult.harness, "codex")
    assert.equal(defaultResult.finalMessage, "codex:hi")

    // Explicit harnessId routes to Claude without changing Orchestrator
    const claudeResult = yield* orchestrator.runTurn({
      prompt: "review",
      cwd: "/repo",
      harnessId: "claude-code"
    })
    assert.equal(claudeResult.harness, "claude-code")
    assert.equal(claudeResult.finalMessage, "claude:review")

    // Unknown harness fails with typed HarnessNotFoundError
    const missingErr = yield* orchestrator
      .runTurn({ prompt: "hi", cwd: "/repo", harnessId: "gemini-cli" })
      .pipe(Effect.flip)
    assert.equal(missingErr._tag, "HarnessNotFoundError")
    if (missingErr._tag === "HarnessNotFoundError") {
      assert.deepEqual(missingErr.available, ["codex", "claude-code"])
    }
  }).pipe(Effect.provide(orchestratorLayer))
})

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log("Running number-ten Step 01 verification suite...\n")
  await runCase("buildCodexExecArgs (initial + resume)", testBuildCodexExecArgs)
  await runCase("parseCodexJsonlLine (known, raw fallback, malformed)", testParseCodexJsonlLine)
  await runCase("CodexHarness streaming + multi-turn resume", testCodexStreamingAndResume)
  await runCase("fault injection: non-zero exit + stderr capture", testNonZeroExitFailure)
  await runCase("fault injection: structured turn.failed", testStructuredTurnFailure)
  await runCase("fault injection: spawn failure -> HarnessSpawnError", testSpawnError)
  await runCase("fault injection: fiber interrupt closes child process scope", testInterruptClosesChildScope)
  await runCase("composability: multi-harness routing via HarnessRegistry", testMultiHarnessComposability)
  console.log("\nAll 8 verification cases passed.")
}

main().catch((err) => {
  console.error("\nVerification failed:", err)
  process.exit(1)
})
