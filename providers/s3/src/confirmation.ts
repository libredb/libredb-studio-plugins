/**
 * The s3api language's confirmation reader (`/statementLanguageData/confirmation/function`), at its slot of the
 * function table (`functions.ts`). Studio calls it on its server, synchronously, with the text and, where it tells it,
 * the connection, and its answer is the gate's whole answer (`decidesAlone`), for a text within the language's
 * `maxTextBytes`, the console's own bound.
 *
 * It is the console parser the record runs (`parseS3Command`), read with what the connection says of writes and nothing
 * else of it: an accepted read names no operation and nothing asks, an accepted write names its command and what the
 * person is asked, and a refused command is refused before anything is sent with the parser's sentence, a write on a
 * connection that allows none among them. An --endpoint-url, a --region or a bucket that names another connection's is
 * accepted here and refused by the record, which parses with the connection's whole context; so is a write where Studio
 * tells the reader no connection. A parser's sentence can echo a word the command typed, and Studio refuses a
 * sentence holding a control, format or separator character, which it shows as one line; so the reader writes each such
 * character as the \u escape of each of its UTF-16 code units (`shownSentence`, the one rule the record's console
 * refusal is written by too), and the verdict stays the parser's.
 *
 * A write asks for the connection's name, with one line that names what it destroys or replaces, or for a plain click
 * where it destroys no stored bytes. The line states what the write does wherever it runs, with
 * the condition the server decides ("unless the bucket keeps versions"), and never what is there. A copy asks for the
 * name because it replaces an object already at the name it writes, and an abort because the parts it deletes cannot be
 * sent again without the file. A tag set changes no byte of the object, and its answer shows what each tag was; a bucket
 * that was made can be removed.
 *
 * A name is shown in JSON's quotes, in full, since the person is to see which object it is: one too long for the
 * dialog is named by its length, so nothing listed reads as a name it is not, and no character of a name can reorder
 * the line or be there without being drawn.
 */
import {
  CONFIRMATION_TARGET_MAX_CHARACTERS,
  type ConfirmationConnection,
  type ConfirmationReading,
  type ConfirmationTypedAsk,
} from "@libredb/provider-sdk/calls";
import { writeStanceOf } from "./connection-options";
import { isS3WriteCommand, parseS3Command, type S3WriteCommand } from "./console/commands";
import type { S3ObjectName } from "./errors";
import { shownSentence } from "./shown";

/** The names a line holds are at most four, each with room for the words around it. */
const NAME_MAX_CHARACTERS = Math.floor(CONFIRMATION_TARGET_MAX_CHARACTERS / 4) - 128;

/** `name` as the dialog shows it, or by its length where it is too long to show. */
function named(name: string): string {
  const shown = shownSentence(JSON.stringify(name));
  return shown.length <= NAME_MAX_CHARACTERS
    ? shown
    : `a name of ${name.length.toLocaleString("en-US")} characters, too long to show`;
}

const object = ({ bucket, key }: S3ObjectName): string => `object ${named(key)} in bucket ${named(bucket)}`;

/** The line that names what `command` destroys or replaces, or undefined where it does neither for good. */
function destroyed(command: S3WriteCommand): string | undefined {
  switch (command.kind) {
    case "rm":
    case "delete-object":
      return command.versionId === undefined
        ? `${object(command)}: deleted for good unless the bucket keeps versions`
        : `version ${named(command.versionId)} of ${object(command)}: deleted for good`;
    case "cp":
    case "copy-object":
      return `${object(command)}: replaced if it is there, for good unless the bucket keeps versions`;
    case "abort-multipart-upload":
      return `unfinished upload ${named(command.uploadId)} of ${object(command)}: its parts are deleted for good`;
    case "rb":
      return `bucket ${named(command.bucket)}: deleted if it is empty, with any unfinished upload in it`;
    case "mb":
    case "put-object-tagging":
      return undefined;
  }
}

/** The confirmation gate's reading of one command: the write it is, if any, or the parser's refusal, as Studio shows it. */
export function s3Confirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const parsed = parseS3Command(text, connection === undefined ? {} : writeStanceOf(connection));
  if (!parsed.ok) return { kind: "refusal", sentence: shownSentence(parsed.refusal.message) };
  const { command } = parsed.parsed;
  if (!isS3WriteCommand(command)) return { kind: "operations", operations: [] };
  const target = destroyed(command);
  const typed: ConfirmationTypedAsk | undefined =
    target === undefined ? undefined : { type: "connection-name", targets: [target] };
  return { kind: "operations", operations: [command.kind], ...(typed === undefined ? {} : { typed }) };
}
