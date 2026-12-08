import path from "node:path"
import readline from "node:readline"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Layer } from "effect"
import { CodexOnlyRegistryLayer } from "./adapters/codex/adapter.js"
import { Orchestrator } from "./core/orchestrator.js"
import type { OrchestratorError } from "./domain/errors.js"
import type { OrchestratorEvent } from "./domain/events.js"
import type { ApprovalPolicy, SandboxMode, TurnRequest } from "./domain/turn.js"

interface CliOptions {
  readonly prompt?: string
  readonly cwd: string
  readonly harnessId?: string
  readonly harnessThreadId?: string
  readonly model?: string
  readonly sandbox?: SandboxMode
  readonly approvalPolicy?: ApprovalPolicy
  readonly ephemeral: boolean
  readonly skipGitRepoCheck: boolean
  readonly jsonOutput: boolean
  readonly help: boolean
}

const VALID_SANDBOXES = new Set<SandboxMode>([
  "read-only",
  "workspace-write",
  "danger-full-access"
])

const VALID_APPROVALS = new Set<ApprovalPolicy>([
  "untrusted",
  "on-failure",
  "on-request",
  "never"
])

function printHelp(): string {
  return [
    "number-ten — Effect-first coding agent orchestrator (Step 01: Codex)",
    "",
    "Usage:",
    "  pnpm start -- [options] [prompt]",
    "  pnpm start                      (interactive multi-turn REPL)",
    "",
    "Options:",
    "  -C, --cwd <dir>            Working directory for the harness (default: process.cwd())",
    "  -m, --model <model>        Override model passed to the harness",
    "  -s, --sandbox <mode>       read-only | workspace-write | danger-full-access",
    "      --approval <policy>    untrusted | on-failure | on-request | never",
    "  -t, --thread <id>          Resume an existing harness thread id",
    "      --harness <id>         Target harness id (default: codex)",
    "      --ephemeral            Do not persist harness session files on disk",
    "      --skip-git-repo-check  Allow running outside a git repository",
    "      --json                 Emit normalized OrchestratorEvent JSONL to stdout",
    "  -h, --help                 Show this help message",
    "",
    "Interactive REPL commands:",
    "  /new                       Reset thread id and start a fresh conversation",
    "  /thread                    Show the current harness thread id",
    "  /exit                      Quit number-ten"
  ].join("\n")
}

function parseArgs(argv: ReadonlyArray<string>): CliOptions {
  let cwd = process.cwd()
  let harnessId: string | undefined
  let harnessThreadId: string | undefined
  let model: string | undefined
  let sandbox: SandboxMode | undefined
  let approvalPolicy: ApprovalPolicy | undefined
  let ephemeral = false
  let skipGitRepoCheck = false
  let jsonOutput = false
  let help = false
  const positionals: Array<string> = []

  const takeValue = (flag: string, i: number): string => {
    const val = argv[i + 1]
    if (val === undefined) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1))
      break
    }
    switch (arg) {
      case "-h":
      case "--help":
        help = true
        break
      case "-C":
      case "--cwd":
        cwd = path.resolve(takeValue(arg, i))
        i++
        break
      case "-m":
      case "--model":
        model = takeValue(arg, i)
        i++
        break
      case "-s":
      case "--sandbox": {
        const value = takeValue(arg, i) as SandboxMode
        if (!VALID_SANDBOXES.has(value)) {
          throw new Error(
            `Invalid --sandbox "${value}". Expected one of: ${[...VALID_SANDBOXES].join(", ")}`
          )
        }
        sandbox = value
        i++
        break
      }
      case "--approval": {
        const value = takeValue(arg, i) as ApprovalPolicy
        if (!VALID_APPROVALS.has(value)) {
          throw new Error(
            `Invalid --approval "${value}". Expected one of: ${[...VALID_APPROVALS].join(", ")}`
          )
        }
        approvalPolicy = value
        i++
        break
      }
      case "-t":
      case "--thread":
        harnessThreadId = takeValue(arg, i)
        i++
        break
      case "--harness":
        harnessId = takeValue(arg, i)
        i++
        break
      case "--ephemeral":
        ephemeral = true
        break
      case "--skip-git-repo-check":
        skipGitRepoCheck = true
        break
      case "--json":
        jsonOutput = true
        break
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown option: ${arg}`)
        }
        positionals.push(arg)
    }
  }

  const prompt = positionals.length > 0 ? positionals.join(" ").trim() : undefined

  return {
    ...(prompt ? { prompt } : {}),
    cwd,
    ...(harnessId ? { harnessId } : {}),
    ...(harnessThreadId ? { harnessThreadId } : {}),
    ...(model ? { model } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(approvalPolicy ? { approvalPolicy } : {}),
    ephemeral,
    skipGitRepoCheck,
    jsonOutput,
    help
  }
}

function renderEvent(
  event: OrchestratorEvent,
  jsonOutput: boolean
): Effect.Effect<void> {
  if (jsonOutput) {
    return Console.log(JSON.stringify(event))
  }

  switch (event._tag) {
    case "ThreadStarted":
      return Console.log(`[${event.harness}] thread ${event.harnessThreadId}`)
    case "TurnStarted":
      return Effect.void
    case "Reasoning":
      return Console.log(`[thinking] ${event.text}`)
    case "CommandStarted":
      return Console.log(`[cmd:start] ${event.command}`)
    case "CommandCompleted": {
      const code = event.exitCode === null ? "?" : String(event.exitCode)
      const preview = event.output.trim()
      const suffix = preview.length > 0 ? `\n${preview}` : ""
      return Console.log(`[cmd:done exit=${code}] ${event.command}${suffix}`)
    }
    case "FileChange": {
      const summary = event.changes
        .map((change) => `${change.kind}:${change.path}`)
        .join(", ")
      return Console.log(`[files:${event.status}] ${summary}`)
    }
    case "AgentMessage":
      return Console.log(`\n${event.text}\n`)
    case "TurnCompleted": {
      if (!event.usage) {
        return Effect.void
      }
      const cached =
        event.usage.cachedInputTokens !== undefined
          ? ` (cached ${event.usage.cachedInputTokens})`
          : ""
      return Console.log(
        `[usage] in=${event.usage.inputTokens}${cached} out=${event.usage.outputTokens}`
      )
    }
    case "TurnFailed":
      return Console.error(`[${event.harness}:failed] ${event.message}`)
    case "RawEvent":
      return Effect.void
  }
}

function formatOrchestratorError(error: OrchestratorError): string {
  switch (error._tag) {
    case "HarnessNotFoundError":
      return `Unknown harness "${error.harnessId}". Available: ${error.available.join(", ")}`
    case "HarnessSpawnError":
      return error.message
    case "HarnessProtocolError":
      return `[protocol:${error.harnessId}] ${error.message}`
    case "HarnessProcessError":
      return error.message
    case "TurnFailedError":
      return `[turn failed:${error.harnessId}] ${error.message}`
  }
}

function buildTurnRequest(
  options: CliOptions,
  prompt: string,
  activeThreadId?: string
): TurnRequest {
  const threadId = activeThreadId ?? options.harnessThreadId
  return {
    prompt,
    cwd: options.cwd,
    ...(options.harnessId ? { harnessId: options.harnessId } : {}),
    ...(threadId ? { harnessThreadId: threadId } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
    ...(options.ephemeral ? { ephemeral: true } : {}),
    ...(options.skipGitRepoCheck ? { skipGitRepoCheck: true } : {})
  }
}

const askLine = (
  rl: readline.Interface,
  promptText: string
): Effect.Effect<string | null> =>
  Effect.callback<string | null>((resume) => {
    const onTerminate = () => {
      cleanup()
      resume(Effect.succeed(null))
    }
    const cleanup = () => {
      rl.off("close", onTerminate)
      rl.off("SIGINT", onTerminate)
    }
    rl.once("close", onTerminate)
    rl.once("SIGINT", onTerminate)
    rl.question(promptText, (answer) => {
      cleanup()
      resume(Effect.succeed(answer))
    })
    return Effect.sync(cleanup)
  })

const runInteractive = (options: CliOptions) =>
  Effect.scoped(
    Effect.gen(function*() {
      const orchestrator = yield* Orchestrator
      const harnesses = yield* orchestrator.listHarnesses
      let activeThreadId = options.harnessThreadId

      yield* Console.log(
        `number-ten ready | harnesses: ${harnesses.join(", ")} | cwd: ${options.cwd}`
      )
      yield* Console.log(
        "Type a prompt to run a turn (/new to reset thread, /thread to inspect, /exit to quit)."
      )

      const rl = yield* Effect.acquireRelease(
        Effect.sync(() =>
          readline.createInterface({
            input: process.stdin,
            output: process.stdout
          })
        ),
        (iface) => Effect.sync(() => iface.close())
      )

      while (true) {
        const line = yield* askLine(rl, "\n#10> ")
        if (line === null) {
          break
        }
        const trimmed = line.trim()
        if (trimmed.length === 0) {
          continue
        }
        if (trimmed === "/exit" || trimmed === "/quit") {
          break
        }
        if (trimmed === "/new") {
          activeThreadId = undefined
          yield* Console.log("Started a fresh thread (next prompt will create a new session).")
          continue
        }
        if (trimmed === "/thread") {
          yield* Console.log(
            activeThreadId
              ? `Current harness thread: ${activeThreadId}`
              : "No active harness thread yet."
          )
          continue
        }

        const request = buildTurnRequest(options, trimmed, activeThreadId)
        const outcome = yield* orchestrator
          .runTurn(request, (event) => renderEvent(event, options.jsonOutput))
          .pipe(Effect.result)

        if (outcome._tag === "Success") {
          if (outcome.success.harnessThreadId) {
            activeThreadId = outcome.success.harnessThreadId
          }
        } else {
          yield* Console.error(`Error: ${formatOrchestratorError(outcome.failure)}`)
        }
      }
    })
  )

const main = Effect.gen(function*() {
  const options = yield* Effect.try({
    try: () => parseArgs(process.argv.slice(2)),
    catch: (err) => (err instanceof Error ? err.message : String(err))
  }).pipe(
    Effect.catch((message) =>
      Console.error(`Argument error: ${message}\n\n${printHelp()}`).pipe(
        Effect.andThen(Effect.sync(() => process.exit(2)))
      )
    )
  )

  if (!options) {
    return
  }

  if (options.help) {
    yield* Console.log(printHelp())
    return
  }

  if (options.prompt) {
    const orchestrator = yield* Orchestrator
    const request = buildTurnRequest(options, options.prompt)
    const outcome = yield* orchestrator
      .runTurn(request, (event) => renderEvent(event, options.jsonOutput))
      .pipe(Effect.result)

    if (outcome._tag === "Failure") {
      yield* Console.error(`Error: ${formatOrchestratorError(outcome.failure)}`)
      process.exitCode = 1
    }
    return
  }

  yield* runInteractive(options)
})

const AppLayer = Orchestrator.layer.pipe(
  Layer.provide(CodexOnlyRegistryLayer),
  Layer.provide(NodeServices.layer)
)

NodeRuntime.runMain(main.pipe(Effect.provide(AppLayer)))
