import { Schema } from "effect"
import { OrchestratorEvent, TokenUsage } from "./events.js"

/**
 * Canonical request and result types for executing a single agent turn.
 */

export const SandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access"
])
export type SandboxMode = typeof SandboxMode["Type"]

export const ApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never"
])
export type ApprovalPolicy = typeof ApprovalPolicy["Type"]

export const TurnRequest = Schema.Struct({
  /** The prompt / instruction to send to the harness. */
  prompt: Schema.NonEmptyString,
  /** Working directory the harness should operate in. */
  cwd: Schema.NonEmptyString,
  /** Target harness id (defaults to the registry's default harness). */
  harnessId: Schema.optionalKey(Schema.String),
  /** Existing harness-native thread/session id to resume a conversation. */
  harnessThreadId: Schema.optionalKey(Schema.String),
  /** Optional model override passed through to the harness. */
  model: Schema.optionalKey(Schema.String),
  /** Optional sandbox policy override. */
  sandbox: Schema.optionalKey(SandboxMode),
  /** Optional approval policy override (e.g. "never" for non-interactive runs). */
  approvalPolicy: Schema.optionalKey(ApprovalPolicy),
  /** When true, ask the harness not to persist its own session file on disk. */
  ephemeral: Schema.optionalKey(Schema.Boolean),
  /** Allow running outside a git repository. */
  skipGitRepoCheck: Schema.optionalKey(Schema.Boolean)
})
export type TurnRequest = typeof TurnRequest["Type"]

export const TurnResult = Schema.Struct({
  harness: Schema.String,
  harnessThreadId: Schema.optionalKey(Schema.String),
  finalMessage: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(TokenUsage),
  events: Schema.Array(OrchestratorEvent)
})
export type TurnResult = typeof TurnResult["Type"]
