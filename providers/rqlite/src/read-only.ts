/**
 * The gate of a read-only connection, which every statement of the editor, every plan and every maintenance operation
 * passes before it is sent. It lets pass what reads by its own words (gate.ts), where no function in it acts on the
 * server and none is unknown to this package (functions.ts). What passes goes to the route of the server that refuses a
 * write, and the client sends to no other on such a connection (client.ts).
 */
import { refusedBeforeSend, RqliteError } from "./errors";
import { effectIn, unknownIn } from "./functions";
import type { Verdict } from "./gate";
import { shownSentence } from "./shown";
import type { Token } from "./texts";

export interface Gated {
  readonly readOnly: boolean;
  readonly verdict: Verdict;
  readonly tokens: readonly Token[];
  /** The names of the server's functions and modules that this package does not know. */
  readonly unknown: () => Promise<ReadonlySet<string>>;
}

async function namesUnknown({ unknown }: Gated): Promise<ReadonlySet<string>> {
  try {
    return await unknown();
  } catch (error) {
    if (!(error instanceof RqliteError)) throw error;
    throw new RqliteError(
      error.kind,
      `The names of the server's functions could not be read, so nothing runs on this read-only connection. ${error.message}`,
      "not-sent",
    );
  }
}

/** @throws The refusal of a statement that must not run, or the failure of the request for the function names. */
export async function refuseWrite(gated: Gated): Promise<void> {
  const { readOnly, verdict, tokens } = gated;
  if (!readOnly) return;
  if (verdict.route === "write") {
    throw refusedBeforeSend(
      `${verdict.verb} is not a read, and this connection is read-only: turn off Read-only in its settings to run it.`,
    );
  }
  const effect = effectIn(tokens);
  if (effect !== undefined) {
    throw refusedBeforeSend(`This text calls ${effect}, which acts on the server, and this connection is read-only.`);
  }
  const name = unknownIn(tokens, await namesUnknown(gated));
  if (name === undefined) return;
  throw refusedBeforeSend(
    shownSentence(`This text names ${name}, which this package does not know, and this connection is read-only.`),
  );
}
