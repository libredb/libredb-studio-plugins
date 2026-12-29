/** What each of the three ways of a statement is given, and what it answers. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { SpannerClient } from "./client";
import type { SpannerError } from "./errors";
import type { ResultBudget } from "./part-decoder";
import type { Run } from "./runs";
import type { Sessions } from "./sessions";
import type { Statement } from "./statement-kind";

export interface LaneInput {
  readonly client: SpannerClient;
  readonly sessions: Sessions;
  readonly run: Run;
  readonly statement: Statement;
  readonly page: PageBound;
  /** When the statement's time is over; the run is stopped then, and a call of the lane ends a little later. */
  readonly deadline: number;
  /** A budget for one result, of `bytes` where that is less than a result may become. */
  readonly budgetFor: (bytes?: number, refusal?: SpannerError) => ResultBudget;
  /** The waits before an aborted write is sent again and between two looks at an operation, shortened by a test. */
  readonly pace: number;
}

export type LaneAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

/** A signal that never fires, for a call whose answer is waited for whatever happens. */
export const NEVER = new AbortController().signal;

export const NOTHING_WRITTEN = "Nothing was written.";
