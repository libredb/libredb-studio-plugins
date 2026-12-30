/**
 * One run of the editor's text: held to what may be sent (gate.ts), then read page by page (pages.ts). The editor, an
 * export and a click in the tree all come through here, and nothing else sends a query.
 */
import type { ExecuteAnswer, PageBound } from "@libredb/provider-sdk/calls";
import type { Send } from "./client";
import { readStatement } from "./gate";
import { type PagedRead, pagedRead } from "./pages";
import type { Positions } from "./positions";
import type { Run } from "./runs";
import { selectListOf } from "./select-list";
import type { Usage } from "./usage";

export interface RunInput {
  /** Sends within the call's time, for the statement that is sent. */
  readonly sendFor: (statement: string) => Send;
  readonly positions: Positions;
  readonly run: Run;
  readonly statement: string;
  readonly page: PageBound;
  readonly usage: () => Usage | undefined;
}

export async function runStatement(input: RunInput): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  const { sendFor, positions, run, statement: text, page, usage } = input;
  let result: PagedRead | undefined;
  try {
    const { statement, tokens } = readStatement(text);
    const list = selectListOf(tokens);
    result = await pagedRead({ send: sendFor(statement), positions, run, statement, text, list, page, usage });
    return { results: [result.source], warnings: result.warnings, pageApplied: !("unlimited" in page) };
  } finally {
    // The result lets go of its run as it is closed.
    if (result === undefined) run.end();
  }
}
