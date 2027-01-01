/** One run of the editor's text: read, held to what the server states, sent, and read part by part (pages.ts). */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import type { Description } from "./description";
import { pagedRead } from "./pages";
import type { Positions } from "./positions";
import { type ReaderContext, readerOf } from "./reader";
import { readRequest } from "./request";
import type { Run } from "./runs";

export interface RunInput extends ReaderContext {
  /** Sends within the execute call's time. */
  readonly send: Send;
  readonly description: Description;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

/** What a run answers beside its time. */
type RunAnswer = Omit<ExecuteAnswer, "executionTimeMs">;

export async function runStatement(input: RunInput): Promise<RunAnswer> {
  const { send, run, page, statement: text, positions, description, addresses } = input;
  try {
    const request = readRequest(text, description, addresses);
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
