/** One run of the editor's text: read, and answered part by part by the operation it names. */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Reader } from "./client";
import { MESSAGE_COLUMNS, PARTITION_COLUMNS } from "./entry";
import { refusedBeforeSend } from "./errors";
import { readMessages } from "./messages";
import { topicText } from "./names";
import { NO_MAY_OPEN, type Opening, openingFor } from "./opening";
import { pagedRead, type Reading, type RunContext } from "./pages";
import type { Positions } from "./positions";
import { type EditorRequest, readRequest } from "./request";
import type { Run } from "./runs";
import { readSubscriptions, SUBSCRIPTION_COLUMNS } from "./subscriptions";
import type { Search } from "./withheld";

export interface RunInput {
  readonly reader: Reader;
  readonly search: Search;
  readonly readOnly: boolean;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
}

function readingOf(request: EditorRequest): {
  readonly columns: readonly string[];
  readonly first: Reading;
  readonly limit: number | undefined;
} {
  return request.operation === "messages"
    ? {
        columns: request.partition === undefined ? MESSAGE_COLUMNS : PARTITION_COLUMNS,
        first: readMessages(request),
        limit: request.limit,
      }
    : { columns: SUBSCRIPTION_COLUMNS, first: readSubscriptions(request), limit: undefined };
}

/** What the run reads with. Its proofs are its own, so a page that goes on asks for a topic's settings again. */
function contextOf({ reader, search, readOnly }: RunInput, mayOpen: boolean): RunContext {
  const openings = new Map<string, Promise<Opening>>();
  return {
    reader,
    search,
    openingFor(topic) {
      const name = topicText(topic);
      const asked = openings.get(name) ?? openingFor(reader, topic, { mayOpen, readOnly });
      openings.set(name, asked);
      return asked;
    },
    received: 0,
    unanswered: 0,
  };
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { statement, page, run, positions, readOnly } = input;
  try {
    const request = readRequest(statement);
    if ("refusal" in request) throw refusedBeforeSend(request.refusal);
    if (request.mayOpen && readOnly) throw refusedBeforeSend(NO_MAY_OPEN);
    const { result, notices } = await pagedRead({
      context: contextOf(input, request.mayOpen),
      positions,
      run,
      text: statement,
      page,
      ...readingOf(request),
    });
    return {
      results: [result],
      warnings: notices.map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    // A read that began lets go of its run as it is closed. One that failed has requests out that nobody waits for.
    run.stop();
    run.end();
    throw error;
  }
}
