/**
 * One run of the editor's text: sent once as it stands, and read as Studio asks for its rows. A page is the query
 * again with more of its rows passed over, since the package adds nothing to a text.
 */
import {
  type CallContext,
  type ExecuteAnswer,
  type ExecuteRequest,
  type PageBound,
  readerSource,
  type ResultSource,
} from "@libredb/provider-sdk/calls";
import type { Client } from "./client";
import { notSent, toThrown } from "./errors";
import { OFFSET_OF_HAS, unknownNames } from "./notices";
import { type Reading, readText } from "./reading";
import { AnswerRows } from "./rows";
import type { Runs } from "./runs";
import { unknownOf } from "./schema";
import { createStop, type Stop } from "./stop";

export interface RunSession {
  readonly client: Client;
  readonly runs: Runs;
  readonly statementTimeoutMs: number | undefined;
}

const MAX_TEXT_BYTES = 262_144;

/** Refuses a text Dgraph could not read as it was written. */
function checkText(text: string): void {
  if (text.trim() === "") throw notSent("The query is empty.");
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw notSent("The query is longer than 256 KiB, the most this provider sends.");
  }
  if (!text.isWellFormed()) throw notSent("The query holds half of a character, which cannot be sent.");
}

interface RowsInput {
  readonly session: RunSession;
  readonly text: string;
  readonly reading: Reading;
  readonly page: PageBound;
  readonly stop: Stop;
  /** Told once nothing of the run is left. */
  readonly ended: () => void;
}

/** Sends the query, and answers its rows once the first ones came. */
async function rowsResult({ session, text, reading, page, stop, ended }: RowsInput): Promise<ResultSource> {
  const { client } = session;
  const bounds = "unlimited" in page ? { offset: 0, limit: Number.POSITIVE_INFINITY } : page;
  const rows = new AnswerRows(await client.query(text, stop), {
    ...bounds,
    reading,
    failed: (said) => client.failed(text, said),
    filtered: client.filtered,
  });
  const over = (): void => {
    rows.close();
    ended();
  };
  try {
    await rows.begin();
  } catch (error) {
    over();
    throw error;
  }
  return readerSource(
    rows.columns,
    {
      textPlaces: rows.textPlaces,
      async read() {
        try {
          return await rows.next();
        } catch (error) {
          over();
          throw toThrown(error);
        }
      },
      async close() {
        over();
        const { rowCount, notices } = rows;
        return {
          ...(rowCount === undefined ? {} : { rowCount }),
          ...(notices.length === 0 ? {} : { warnings: notices.map((message) => ({ message })) }),
        };
      },
    },
    { sparseRows: true, jsonTexts: rows.jsonTexts },
  );
}

export async function runStatement(
  session: RunSession,
  { statement, page, runId }: ExecuteRequest,
  ctx: CallContext,
): Promise<Omit<ExecuteAnswer, "executionTimeMs">> {
  checkText(statement);
  const reading = readText(statement);
  const stop = createStop(ctx, session.statementTimeoutMs);
  let letGo: (() => void) | undefined;
  const ended = (): void => {
    stop.over();
    letGo?.();
  };
  try {
    letGo = session.runs.start(runId, stop);
    const isFirst = "unlimited" in page || page.offset === 0;
    // Asked before the query, whose answer says nothing of a name that is wrong.
    const unknown = isFirst ? await unknownOf((text) => session.client.data(text, stop), reading.names) : [];
    const warnings = [
      ...(unknown.length === 0 ? [] : [unknownNames(unknown)]),
      ...(isFirst && reading.passesOver ? [OFFSET_OF_HAS] : []),
    ];
    const result = await rowsResult({ session, text: statement, reading, page, stop, ended });
    return {
      results: [result],
      warnings: warnings.map((message) => ({ message })),
      pageApplied: !("unlimited" in page),
    };
  } catch (error) {
    ended();
    throw error;
  }
}
