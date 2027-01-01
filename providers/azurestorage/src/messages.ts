/**
 * The next messages of a queue, looked at and left where they are. A queue has no place to go on from, so what it
 * shows at once is the whole result.
 */
import { type Column, type ResultSource, sparseRowsSource } from "@libredb/provider-sdk/calls";
import type { XmlElement } from "@libredb/provider-sdk/xml";
import type { Send } from "./client";
import { LEFT_IN_PLACE, MAY_BE_MORE } from "./notices";
import type { MessagesRequest } from "./request";
import { PEEK_MAX } from "./requests";
import { isoOfDate } from "./times";
import { readMessages, textOf } from "./xml";

const COLUMNS: readonly Column[] = [
  { name: "text", type: "string" },
  { name: "decoded", type: "string" },
  { name: "inserted", type: "datetime" },
  { name: "expires", type: "datetime" },
  { name: "times_taken", type: "number" },
  { name: "id", type: "string" },
];

/** Shorter texts are base64 by chance: the word test is. */
const SHORTEST_BASE64 = 8;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The text a message holds as base64, as many clients write it; undefined for a message that is not. */
export function decodedText(text: string): string | undefined {
  if (text.length < SHORTEST_BASE64) return undefined;
  const bytes = Buffer.from(text, "base64");
  // One text has one spelling in base64, so any other text that decodes is told apart here.
  if (bytes.toString("base64") !== text) return undefined;
  try {
    const decoded = UTF8.decode(bytes);
    return CONTROL.test(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

function rowOf(message: XmlElement): readonly unknown[] {
  const text = textOf(message, "MessageText") ?? "";
  const [inserted, expires] = ["InsertionTime", "ExpirationTime"].map((name) => textOf(message, name));
  const taken = textOf(message, "DequeueCount");
  return [
    text,
    decodedText(text),
    inserted === undefined ? undefined : isoOfDate(inserted),
    expires === undefined ? undefined : isoOfDate(expires),
    taken === undefined ? undefined : Number(taken),
    textOf(message, "MessageId"),
  ];
}

export async function peekMessages(
  send: Send,
  { queue, limit = PEEK_MAX }: MessagesRequest,
): Promise<{ readonly source: ResultSource; readonly notices: readonly string[] }> {
  const { bytes } = await send({ row: "peek", queue, count: limit });
  const rows = readMessages(bytes, rowOf);
  return {
    source: sparseRowsSource(COLUMNS, rows, rows.length),
    notices: [LEFT_IN_PLACE, ...(rows.length === PEEK_MAX ? [MAY_BE_MORE] : [])],
  };
}
