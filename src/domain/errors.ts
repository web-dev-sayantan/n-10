import { Schema } from "effect"

/**
 * Typed domain errors for `number-ten`.
 *
 * Every expected failure is modeled as a `Schema.TaggedError` so callers
 * (CLI today, HTTP/WS daemon later) can match exhaustively with
 * `Effect.catchTag` / `Effect.catchTags` without inspecting `err.name` strings.
 */

export class HarnessNotFoundError extends Schema.TaggedError<HarnessNotFoundError>()(
  "HarnessNotFoundError",
  {
    harnessId: Schema.String,
    available: Schema.Array(Schema.String)
  }
) {}

export class HarnessSpawnError extends Schema.TaggedError<HarnessSpawnError>()(
  "HarnessSpawnError",
  {
    harnessId: Schema.String,
    command: Schema.String,
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Defect())
  }
) {}

export class HarnessProtocolError extends Schema.TaggedError<HarnessProtocolError>()(
  "HarnessProtocolError",
  {
    harnessId: Schema.String,
    line: Schema.String,
    message: Schema.String
  }
) {}

export class HarnessProcessError extends Schema.TaggedError<HarnessProcessError>()(
  "HarnessProcessError",
  {
    harnessId: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.optionalKey(Schema.String),
    stderr: Schema.String,
    message: Schema.String
  }
) {}

export class TurnFailedError extends Schema.TaggedError<TurnFailedError>()(
  "TurnFailedError",
  {
    harnessId: Schema.String,
    message: Schema.String
  }
) {}

export type HarnessError =
  | HarnessSpawnError
  | HarnessProtocolError
  | HarnessProcessError
  | TurnFailedError

export type OrchestratorError = HarnessNotFoundError | HarnessError
