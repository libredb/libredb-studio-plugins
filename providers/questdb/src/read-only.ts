/**
 * The one gate every statement and plan passes before it is sent, also one of a connection that may write.
 *
 * On a read-only connection the server itself says what a text is, without running it, and only a read or a plan runs.
 * A function that acts on the server can stand in a read, so the text may name none (functions.ts). What cannot be
 * found out is refused.
 *
 * On a connection that may write, a text the server may read as another statement than the editor (comments.ts) runs
 * only as a read or a plan: Studio's question before a write would have been about what the editor saw.
 */
import { headColumns, memberOf } from "./answer";
import type { Send } from "./client";
import { readsDifferently } from "./comments";
import { hasStatus, QuestdbError, refusedBeforeSend } from "./errors";
import { effectIn, unknownIn } from "./functions";
import { shownSentence } from "./shown";

export interface Gated {
  readonly readOnly: boolean;
  /** The user's text. */
  readonly text: string;
  /** The text as it will be sent. */
  readonly sent: string;
  readonly send: Send;
  /** What the server calls its functions. */
  readonly functions: () => Promise<readonly string[]>;
}

const RUN_NOTHING = "Nothing was run.";
const NO_ANSWER_ON_KIND = `This server cannot say what a statement does before it runs, so nothing runs on a read-only connection. QuestDB 9.3.5 can. ${RUN_NOTHING}`;
const HIDDEN =
  "A comment in this text holds a quote or --, or the text holds $$ outside quotes, which QuestDB reads in another way than the editor";
const TAKE_OUT = `Take it out. ${RUN_NOTHING}`;

/** What the server says `sent` is: nothing for a read or a plan, or its word for anything else. */
async function writeNamed({ send, sent }: Gated): Promise<string | undefined> {
  const { body } = await send({ route: "validate", sql: sent });
  const type = memberOf(body, "queryType");
  if (type === "EXPLAIN" || (type === undefined && headColumns(body) !== undefined)) return undefined;
  if (type === "EMPTY") return "EMPTY";
  return typeof type === "string" && /^[A-Z ]{1,40}$/.test(type) ? type : "This statement";
}

async function refuseUnknownFunction({ text, functions }: Gated): Promise<void> {
  let listed: readonly string[];
  try {
    listed = await functions();
  } catch (error) {
    if (!(error instanceof QuestdbError)) throw error;
    throw new QuestdbError(
      error.kind,
      `The names of the server's functions could not be read, so nothing runs on this read-only connection. ${RUN_NOTHING} ${error.message}`,
      error.facts,
    );
  }
  const unknown = unknownIn(text, listed);
  if (unknown === undefined) return;
  throw refusedBeforeSend(
    shownSentence(
      `This text names ${unknown}, which this package does not know, and this connection is read-only. ${RUN_NOTHING}`,
    ),
  );
}

/** @throws The refusal of a statement that must not run, or the failure of the request that asked what it is. */
export async function refuseWrite(gated: Gated): Promise<void> {
  const { readOnly, text } = gated;
  if (!readOnly && !readsDifferently(text)) return;
  if (readOnly) {
    const effect = effectIn(text);
    if (effect !== undefined) {
      throw refusedBeforeSend(
        `This text names ${effect}, which acts on the server, and this connection is read-only. ${RUN_NOTHING}`,
      );
    }
    await refuseUnknownFunction(gated);
  }
  let write: string | undefined;
  try {
    write = await writeNamed(gated);
  } catch (error) {
    if (!hasStatus(error, 404)) throw error;
    throw refusedBeforeSend(readOnly ? NO_ANSWER_ON_KIND : `${HIDDEN}. ${TAKE_OUT}`);
  }
  if (write === undefined) return;
  if (write === "EMPTY") throw refusedBeforeSend(readsDifferently(text) ? `${HIDDEN}. ${TAKE_OUT}` : NO_STATEMENT);
  throw refusedBeforeSend(
    readOnly
      ? `${write} is not a read, and this connection is read-only: turn off Read-only in its settings to run it. ${RUN_NOTHING}`
      : `${HIDDEN}, so it would run ${write === "This statement" ? "a statement" : `a statement of the kind ${write}`} that the editor may not show. ${TAKE_OUT}`,
  );
}

export const NO_STATEMENT = "The editor holds no statement. Nothing was sent.";
