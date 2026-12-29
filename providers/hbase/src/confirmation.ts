/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: a put, since it hides the value that was there, and a deleteall.
 *
 * A deleteall without a column takes every column and version of its row, so the row is typed. Where the row is not
 * drawn as it is typed, or is long, it is named with its bytes written out, and the connection's name is typed instead.
 * A whole family is named that way too.
 */
import type { ConfirmationConnection, ConfirmationReading, ConfirmationTypedAsk } from "@libredb/provider-sdk/calls";
import { plainText, quotedForm } from "./bytes";
import { readCommand, type WriteCommand } from "./command";
import { refuseWrite } from "./write-policy";

/** A text whose every character is seen, with single spaces inside of it alone. */
const DRAWN = /^[^\s\p{Default_Ignorable_Code_Point}\u2800]+(?: [^\s\p{Default_Ignorable_Code_Point}\u2800]+)*$/u;
/** The longest row a person is asked to type. */
const MAX_TYPED = 256;
/** The most characters of a name in a sentence; a longer one is shown by its two ends and its length. */
const MAX_NAMED = 1_000;

/** `bytes` as they are typed, or undefined where the drawn text would not say what it is. */
function drawn(bytes: Buffer): string | undefined {
  const text = plainText(bytes);
  return text !== undefined && DRAWN.test(text) ? text : undefined;
}

function named(bytes: Buffer): string {
  const text = drawn(bytes) ?? quotedForm(bytes);
  if (text.length <= MAX_NAMED) return text;
  const half = MAX_NAMED / 2;
  const ends = `${text.slice(0, half).toWellFormed()} ... ${text.slice(-half).toWellFormed()}`;
  return `${ends} (${bytes.length.toLocaleString("en-US")} bytes)`;
}

/** What a deleteall of more than one column asks to be typed. */
function typedOf({ row, column }: Extract<WriteCommand, { readonly name: "deleteall" }>): ConfirmationTypedAsk {
  if (column !== undefined) {
    const target = `every column of the family ${named(column.family)} in the row ${named(row)}, with every version`;
    return { type: "connection-name", targets: [target] };
  }
  const text = drawn(row);
  return text === undefined || text.length > MAX_TYPED
    ? { type: "connection-name", targets: [`the whole row ${named(row)}, with every column and version`] }
    : { type: "text", text };
}

export function hbaseConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const command = readCommand(text);
  if ("refusal" in command) return { kind: "refusal", sentence: command.refusal };
  const refused = refuseWrite(command, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  if (command.name !== "put" && command.name !== "deleteall") return { kind: "operations", operations: [] };
  const operations = [command.name];
  if (command.name === "put" || command.column?.qualifier !== undefined) return { kind: "operations", operations };
  return { kind: "operations", operations, typed: typedOf(command) };
}
