/** One run of the editor's text: read, checked, sent, and read part by part (pages.ts). */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type ReaderContext, readerOf } from "./reader";
import { readRequest } from "./request";
import type { Run } from "./runs";

export interface RunInput extends ReaderContext {
  /** Sends within the execute call's time. */
  readonly send: Send;
  /** The connection's own address, as a user may paste it. */
  readonly address: string;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { send, run, page, statement: text, positions, address } = input;
  try {
    const request = readRequest(text, address);
    const start = () => readerOf(send, request, input);
    const { source, notices } = await pagedRead({ send, run, page, text, positions, start });
    return {
      results: [source],
      warnings: notices.map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    // A read that came back lets go of its run as it is closed.
    run.end();
    throw error;
  }
}
