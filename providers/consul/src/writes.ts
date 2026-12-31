/**
 * The three writes. Each is one request that is never sent twice, and what is told of it is what the server said: a
 * put and a delete also read the key in the same transaction, so whether it was there before is known.
 *
 * A stop of the run does not break off a write that is out (client.ts). Whether it was carried out is told then, or
 * that it is not known, and nothing is asked for afterwards.
 */
import { figureOf, memberOf } from "./answer";
import { entriesIn, isThere, type KvEntry } from "./answers";
import type { Answer, Send } from "./client";
import type { EditorCommand } from "./command";
import { ConsulError, MAY_HAVE_RUN, notConsul } from "./errors";
import { LEADING_SLASH, NOT_COUNTED } from "./notices";
import type { Row } from "./pages";
import type { ConsulRequest } from "./requests";
import { numberCell } from "./values";

export type WriteCommand = Extract<EditorCommand, { readonly name: "kv put" | "kv delete" }>;

export interface Written {
  readonly row: Row;
  readonly notices: readonly string[];
}

const stopped = (sentence: string, fate?: "unknown"): ConsulError =>
  new ConsulError("cancelled", `The run was stopped${sentence}`, fate);

/** What `read` takes of the answer to a write, or what became of the write where `stop` came first. */
async function sent<Read>(
  send: Send,
  request: ConsulRequest,
  stop: AbortSignal,
  read: (answer: Answer) => Read,
): Promise<Read> {
  let told: Read;
  try {
    told = read(await send(request));
  } catch (error) {
    if (!stop.aborted || !(error instanceof ConsulError) || error.fate === "not-sent") throw error;
    if (error.fate === "unknown") throw stopped(`. ${MAY_HAVE_RUN}`, "unknown");
    throw stopped(`, and the server refused the write. ${error.message}`);
  }
  if (stop.aborted) throw stopped(", and the write was carried out.");
  return told;
}

/** Holds the answer to a delete under a prefix, which names no key, to its form. */
function heldToForm({ body }: Answer): void {
  const results = memberOf(body, "Results");
  if (!Array.isArray(results) || results.length > 0 || memberOf(body, "Errors") !== null) throw notConsul(true);
}

/** The entries of an answer to a write of `key`, of which there have to be `count`. */
function entriesOf({ body }: Answer, key: string, count: number): readonly KvEntry[] {
  let entries: readonly KvEntry[];
  try {
    entries = entriesIn(body);
  } catch {
    throw notConsul(true);
  }
  if (entries.length !== count || entries.some((entry) => entry.key !== key)) throw notConsul(true);
  return entries;
}

export async function write(send: Send, command: WriteCommand, stop: AbortSignal): Promise<Written> {
  if (command.name === "kv put") {
    const { key, value, flags = "0", index } = command;
    const request = { name: "put", key, value, flags, ...(index === undefined ? {} : { index }) } as const;
    const entries = await sent(send, request, stop, (answer) => entriesOf(answer, key, 2));
    const [before, after] = entries as [KvEntry, KvEntry];
    const had = figureOf(before.flags) !== 0 && command.flags === undefined;
    return {
      row: [key, !isThere(before), numberCell(after.flags), numberCell(after.modifyIndex)],
      notices: had
        ? [`The flags of this key were ${numberCell(before.flags)} and are 0 now. Write them with -flags.`]
        : [],
    };
  }
  if (command.form === "recurse") {
    await sent(send, { name: "deleteTree", prefix: command.prefix }, stop, heldToForm);
    return { row: [command.prefix, "deleted"], notices: [NOT_COUNTED] };
  }
  const { key, index } = command;
  const request = { name: "delete", key, ...(index === undefined ? {} : { index }) } as const;
  const [before] = (await sent(send, request, stop, (answer) => entriesOf(answer, key, 1))) as [KvEntry];
  const wasThere = isThere(before);
  return { row: [key, wasThere], notices: !wasThere && key.startsWith("/") ? [LEADING_SLASH] : [] };
}
