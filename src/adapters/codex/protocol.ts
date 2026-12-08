import { Effect, Predicate, Schema } from "effect"
import { HarnessProtocolError } from "../../domain/errors.js"
import type { OrchestratorEvent, TokenUsage } from "../../domain/events.js"
import type { TurnRequest } from "../../domain/turn.js"

/**
 * Pure Codex CLI wire protocol module (zero I/O, zero process spawning).
 *
 * Isolating argument building, JSONL schema decoding, and event normalization
 * here keeps the protocol trivially unit-testable without spawning processes.
 */

export const CODEX_HARNESS_ID = "codex" as const

/**
 * Builds the `codex` CLI argument list for a `TurnRequest`.
 *
 * The prompt itself is delivered over `stdin` (`-`) rather than as a positional
 * CLI argument so multiline prompts, large prompts, and prompts starting with
 * `-` are never misinterpreted as flags.
 */
export function buildCodexExecArgs(request: TurnRequest): ReadonlyArray<string> {
  const isResume =
    request.harnessThreadId !== undefined && request.harnessThreadId.length > 0

  const args: Array<string> = isResume ? ["exec", "resume"] : ["exec"]

  args.push("--json")

  if (request.model) {
    args.push("-m", request.model)
  }

  if (request.sandbox) {
    if (isResume) {
      // `codex exec resume` does not accept `-s/--sandbox`, so override via `-c`.
      args.push("-c", `sandbox_mode="${request.sandbox}"`)
    } else {
      args.push("-s", request.sandbox)
    }
  }

  if (request.approvalPolicy) {
    args.push("-c", `approval_policy="${request.approvalPolicy}"`)
  }

  if (request.ephemeral) {
    args.push("--ephemeral")
  }

  if (request.skipGitRepoCheck) {
    args.push("--skip-git-repo-check")
  }

  if (isResume) {
    args.push(request.harnessThreadId!, "-")
  } else {
    args.push("-")
  }

  return args
}

// ---------------------------------------------------------------------------
// Codex JSONL wire schemas (validated via Effect `Schema`)
// ---------------------------------------------------------------------------

const CodexUsageSchema = Schema.Struct({
  input_tokens: Schema.Number,
  cached_input_tokens: Schema.optionalKey(Schema.Number),
  cache_write_input_tokens: Schema.optionalKey(Schema.Number),
  output_tokens: Schema.Number,
  reasoning_output_tokens: Schema.optionalKey(Schema.Number)
})

const CodexAgentMessageItemSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("agent_message"),
  text: Schema.String
})

const CodexReasoningItemSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("reasoning"),
  text: Schema.String
})

const CodexCommandExecutionItemSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("command_execution"),
  command: Schema.String,
  aggregated_output: Schema.optionalKey(Schema.String),
  exit_code: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  status: Schema.String
})

const CodexFileChangeItemSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.Literal("file_change"),
  changes: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      kind: Schema.String
    })
  ),
  status: Schema.String
})

const CodexUnknownItemSchema = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  type: Schema.String
})

const CodexThreadStartedSchema = Schema.Struct({
  type: Schema.Literal("thread.started"),
  thread_id: Schema.String
})

const CodexTurnStartedSchema = Schema.Struct({
  type: Schema.Literal("turn.started")
})

const CodexTurnCompletedSchema = Schema.Struct({
  type: Schema.Literal("turn.completed"),
  usage: Schema.optionalKey(CodexUsageSchema)
})

const CodexTurnFailedSchema = Schema.Struct({
  type: Schema.Literal("turn.failed"),
  error: Schema.optionalKey(
    Schema.Struct({
      message: Schema.String
    })
  ),
  message: Schema.optionalKey(Schema.String)
})

const CodexErrorEventSchema = Schema.Struct({
  type: Schema.Literal("error"),
  message: Schema.String
})

const CodexItemEnvelopeSchema = Schema.Struct({
  type: Schema.Literals(["item.started", "item.updated", "item.completed"]),
  item: Schema.Unknown
})

const CodexBaseEnvelopeSchema = Schema.Struct({
  type: Schema.String
})

const decodeBaseEnvelope = Schema.decodeUnknownEffect(CodexBaseEnvelopeSchema)
const decodeThreadStarted = Schema.decodeUnknownEffect(CodexThreadStartedSchema)
const decodeTurnStarted = Schema.decodeUnknownEffect(CodexTurnStartedSchema)
const decodeTurnCompleted = Schema.decodeUnknownEffect(CodexTurnCompletedSchema)
const decodeTurnFailed = Schema.decodeUnknownEffect(CodexTurnFailedSchema)
const decodeErrorEvent = Schema.decodeUnknownEffect(CodexErrorEventSchema)
const decodeItemEnvelope = Schema.decodeUnknownEffect(CodexItemEnvelopeSchema)

const decodeAgentMessageItem = Schema.decodeUnknownEffect(CodexAgentMessageItemSchema)
const decodeReasoningItem = Schema.decodeUnknownEffect(CodexReasoningItemSchema)
const decodeCommandItem = Schema.decodeUnknownEffect(CodexCommandExecutionItemSchema)
const decodeFileChangeItem = Schema.decodeUnknownEffect(CodexFileChangeItemSchema)
const decodeUnknownItem = Schema.decodeUnknownEffect(CodexUnknownItemSchema)

function mapUsage(raw: typeof CodexUsageSchema["Type"]): TokenUsage {
  return {
    inputTokens: raw.input_tokens,
    outputTokens: raw.output_tokens,
    ...(raw.cached_input_tokens !== undefined
      ? { cachedInputTokens: raw.cached_input_tokens }
      : {}),
    ...(raw.cache_write_input_tokens !== undefined
      ? { cacheWriteInputTokens: raw.cache_write_input_tokens }
      : {}),
    ...(raw.reasoning_output_tokens !== undefined
      ? { reasoningOutputTokens: raw.reasoning_output_tokens }
      : {})
  }
}

const decodeItemEvent = Effect.fnUntraced(function*(
  eventType: "item.started" | "item.updated" | "item.completed",
  rawItem: unknown,
  rawLine: string
): Effect.fn.Return<OrchestratorEvent | null, HarnessProtocolError> {
  const itemMeta = yield* decodeUnknownItem(rawItem).pipe(
    Effect.mapError(
      (err) =>
        new HarnessProtocolError({
          harnessId: CODEX_HARNESS_ID,
          line: rawLine,
          message: `Invalid Codex item payload: ${err.message}`
        })
    )
  )

  switch (itemMeta.type) {
    case "agent_message": {
      if (eventType !== "item.completed") {
        return null
      }
      const item = yield* decodeAgentMessageItem(rawItem).pipe(
        Effect.mapError(
          (err) =>
            new HarnessProtocolError({
              harnessId: CODEX_HARNESS_ID,
              line: rawLine,
              message: `Invalid Codex agent_message item: ${err.message}`
            })
        )
      )
      return {
        _tag: "AgentMessage",
        harness: CODEX_HARNESS_ID,
        itemId: item.id,
        text: item.text
      }
    }

    case "reasoning": {
      if (eventType !== "item.completed") {
        return null
      }
      const item = yield* decodeReasoningItem(rawItem).pipe(
        Effect.mapError(
          (err) =>
            new HarnessProtocolError({
              harnessId: CODEX_HARNESS_ID,
              line: rawLine,
              message: `Invalid Codex reasoning item: ${err.message}`
            })
        )
      )
      return {
        _tag: "Reasoning",
        harness: CODEX_HARNESS_ID,
        itemId: item.id,
        text: item.text
      }
    }

    case "command_execution": {
      const item = yield* decodeCommandItem(rawItem).pipe(
        Effect.mapError(
          (err) =>
            new HarnessProtocolError({
              harnessId: CODEX_HARNESS_ID,
              line: rawLine,
              message: `Invalid Codex command_execution item: ${err.message}`
            })
        )
      )
      if (eventType === "item.started") {
        return {
          _tag: "CommandStarted",
          harness: CODEX_HARNESS_ID,
          itemId: item.id,
          command: item.command
        }
      }
      if (eventType === "item.completed") {
        return {
          _tag: "CommandCompleted",
          harness: CODEX_HARNESS_ID,
          itemId: item.id,
          command: item.command,
          output: item.aggregated_output ?? "",
          exitCode: item.exit_code ?? null,
          status: item.status
        }
      }
      return null
    }

    case "file_change": {
      if (eventType !== "item.completed") {
        return null
      }
      const item = yield* decodeFileChangeItem(rawItem).pipe(
        Effect.mapError(
          (err) =>
            new HarnessProtocolError({
              harnessId: CODEX_HARNESS_ID,
              line: rawLine,
              message: `Invalid Codex file_change item: ${err.message}`
            })
        )
      )
      return {
        _tag: "FileChange",
        harness: CODEX_HARNESS_ID,
        itemId: item.id,
        changes: item.changes,
        status: item.status
      }
    }

    default:
      return {
        _tag: "RawEvent",
        harness: CODEX_HARNESS_ID,
        rawType: `${eventType}:${itemMeta.type}`,
        payload: rawItem
      }
  }
})

/**
 * Parses a single non-empty JSONL line from `codex exec --json` and normalizes
 * it into an `OrchestratorEvent` (or `null` for intermediate item updates that
 * carry no new domain signal).
 */
export const parseCodexJsonlLine = Effect.fn("codex.parseCodexJsonlLine")(
  function*(line: string): Effect.fn.Return<OrchestratorEvent | null, HarnessProtocolError> {
    const parsed = yield* Effect.try({
      try: () => JSON.parse(line) as unknown,
      catch: (err) =>
        new HarnessProtocolError({
          harnessId: CODEX_HARNESS_ID,
          line,
          message: `Malformed JSONL from Codex: ${err instanceof Error ? err.message : String(err)}`
        })
    })

    if (!Predicate.isObject(parsed)) {
      return yield* new HarnessProtocolError({
        harnessId: CODEX_HARNESS_ID,
        line,
        message: "Expected a JSON object on Codex stdout."
      })
    }

    const base = yield* decodeBaseEnvelope(parsed).pipe(
      Effect.mapError(
        (err) =>
          new HarnessProtocolError({
            harnessId: CODEX_HARNESS_ID,
            line,
            message: `Missing or invalid event 'type': ${err.message}`
          })
      )
    )

    switch (base.type) {
      case "thread.started": {
        const ev = yield* decodeThreadStarted(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid thread.started event: ${err.message}`
              })
          )
        )
        return {
          _tag: "ThreadStarted",
          harness: CODEX_HARNESS_ID,
          harnessThreadId: ev.thread_id
        }
      }

      case "turn.started": {
        yield* decodeTurnStarted(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid turn.started event: ${err.message}`
              })
          )
        )
        return {
          _tag: "TurnStarted",
          harness: CODEX_HARNESS_ID
        }
      }

      case "turn.completed": {
        const ev = yield* decodeTurnCompleted(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid turn.completed event: ${err.message}`
              })
          )
        )
        return {
          _tag: "TurnCompleted",
          harness: CODEX_HARNESS_ID,
          ...(ev.usage !== undefined ? { usage: mapUsage(ev.usage) } : {})
        }
      }

      case "turn.failed": {
        const ev = yield* decodeTurnFailed(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid turn.failed event: ${err.message}`
              })
          )
        )
        return {
          _tag: "TurnFailed",
          harness: CODEX_HARNESS_ID,
          message: ev.error?.message ?? ev.message ?? "Codex turn failed"
        }
      }

      case "error": {
        const ev = yield* decodeErrorEvent(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid error event: ${err.message}`
              })
          )
        )
        return {
          _tag: "TurnFailed",
          harness: CODEX_HARNESS_ID,
          message: ev.message
        }
      }

      case "item.started":
      case "item.updated":
      case "item.completed": {
        const env = yield* decodeItemEnvelope(parsed).pipe(
          Effect.mapError(
            (err) =>
              new HarnessProtocolError({
                harnessId: CODEX_HARNESS_ID,
                line,
                message: `Invalid ${base.type} envelope: ${err.message}`
              })
          )
        )
        return yield* decodeItemEvent(env.type, env.item, line)
      }

      default:
        return {
          _tag: "RawEvent",
          harness: CODEX_HARNESS_ID,
          rawType: base.type,
          payload: parsed
        }
    }
  }
)
