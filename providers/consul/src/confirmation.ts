/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: a put, since it replaces the whole value, and a delete. A put that is held to
 * the index 0 only makes a key where there is none, so it does not ask.
 *
 * A delete under a prefix asks for the prefix to be typed. One with a character that is not drawn as it is typed is
 * named with that character written out, and the connection's name is typed instead.
 */
import type { ConfirmationConnection, ConfirmationReading, ConfirmationTypedAsk } from "@libredb/provider-sdk/calls";
import { type EditorCommand, readCommand } from "./command";
import { shownName, shownSentence } from "./shown";
import { refuseWrite } from "./write-policy";

const NONE: ConfirmationReading = Object.freeze({ kind: "operations", operations: [] });

function typedOf(prefix: string): ConfirmationTypedAsk {
  return shownSentence(prefix) === prefix
    ? { type: "text", text: prefix }
    : { type: "connection-name", targets: [`every key that begins with ${shownName(prefix)}`] };
}

function askedOf(command: EditorCommand): ConfirmationReading {
  if (command.name === "kv put") {
    return command.index === "0" ? NONE : { kind: "operations", operations: ["kv put"] };
  }
  if (command.name !== "kv delete") return NONE;
  if (command.form === "key") return { kind: "operations", operations: ["kv delete"] };
  return { kind: "operations", operations: ["kv delete"], typed: typedOf(command.prefix) };
}

export function consulConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const command = readCommand(text);
  if ("refusal" in command) return { kind: "refusal", sentence: shownSentence(command.refusal) };
  const refused = refuseWrite(command, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: `${refused} Nothing was sent.` };
  return askedOf(command);
}
