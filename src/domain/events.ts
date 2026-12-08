import { Schema } from "effect"

/**
 * Canonical, harness-agnostic events emitted by `number-ten`.
 *
 * Adapters (Codex today; Claude Code, ACP, etc. later) translate their wire
 * protocol into this single normalized union. Everything above the adapter
 * layer — orchestrator, CLI, future SQLite event log, and future WebSocket/SSE
 * clients — speaks only `OrchestratorEvent`.
 */

export const TokenUsage = Schema.Struct({
  inputTokens: Schema.Number,
  cachedInputTokens: Schema.optionalKey(Schema.Number),
  cacheWriteInputTokens: Schema.optionalKey(Schema.Number),
  outputTokens: Schema.Number,
  reasoningOutputTokens: Schema.optionalKey(Schema.Number)
})
export type TokenUsage = typeof TokenUsage["Type"]

export const FileChangeEntry = Schema.Struct({
  path: Schema.String,
  kind: Schema.String
})
export type FileChangeEntry = typeof FileChangeEntry["Type"]

export const ThreadStartedEvent = Schema.TaggedStruct("ThreadStarted", {
  harness: Schema.String,
  harnessThreadId: Schema.String
})

export const TurnStartedEvent = Schema.TaggedStruct("TurnStarted", {
  harness: Schema.String
})

export const AgentMessageEvent = Schema.TaggedStruct("AgentMessage", {
  harness: Schema.String,
  itemId: Schema.String,
  text: Schema.String
})

export const ReasoningEvent = Schema.TaggedStruct("Reasoning", {
  harness: Schema.String,
  itemId: Schema.String,
  text: Schema.String
})

export const CommandStartedEvent = Schema.TaggedStruct("CommandStarted", {
  harness: Schema.String,
  itemId: Schema.String,
  command: Schema.String
})

export const CommandCompletedEvent = Schema.TaggedStruct("CommandCompleted", {
  harness: Schema.String,
  itemId: Schema.String,
  command: Schema.String,
  output: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  status: Schema.String
})

export const FileChangeEvent = Schema.TaggedStruct("FileChange", {
  harness: Schema.String,
  itemId: Schema.String,
  changes: Schema.Array(FileChangeEntry),
  status: Schema.String
})

export const TurnCompletedEvent = Schema.TaggedStruct("TurnCompleted", {
  harness: Schema.String,
  usage: Schema.optionalKey(TokenUsage)
})

export const TurnFailedEvent = Schema.TaggedStruct("TurnFailed", {
  harness: Schema.String,
  message: Schema.String
})

/**
 * Forward-compatibility escape hatch: if an upstream harness adds a new event
 * or item type before `number-ten` models it explicitly, we preserve it as a
 * `RawEvent` instead of crashing the stream.
 */
export const RawEvent = Schema.TaggedStruct("RawEvent", {
  harness: Schema.String,
  rawType: Schema.String,
  payload: Schema.Unknown
})

export const OrchestratorEvent = Schema.Union([
  ThreadStartedEvent,
  TurnStartedEvent,
  AgentMessageEvent,
  ReasoningEvent,
  CommandStartedEvent,
  CommandCompletedEvent,
  FileChangeEvent,
  TurnCompletedEvent,
  TurnFailedEvent,
  RawEvent
])

export type OrchestratorEvent = typeof OrchestratorEvent["Type"]
