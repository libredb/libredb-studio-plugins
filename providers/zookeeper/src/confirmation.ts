/**
 * The confirmation reader of the editor's texts, at its slot of the function table (functions.ts). It reads a text as
 * the run does and names what asks first: a set, since it replaces the whole value, a delete, and a setAcl, which can
 * take the rights of the one who sends it. A create replaces nothing, so it does not ask.
 */
import type { ConfirmationConnection, ConfirmationReading } from "@libredb/provider-sdk/calls";
import { type CommandName, readCommand } from "./command";
import { shownSentence } from "./shown";
import { refuseWrite } from "./write-policy";

const ASKS: ReadonlySet<CommandName> = new Set(["set", "delete", "setAcl"]);

export function zookeeperConfirmation(text: string, connection?: ConfirmationConnection): ConfirmationReading {
  const command = readCommand(text);
  if ("refusal" in command) return { kind: "refusal", sentence: shownSentence(command.refusal) };
  const refused = refuseWrite(command, connection?.readOnly === true);
  if (refused !== undefined) return { kind: "refusal", sentence: refused };
  return { kind: "operations", operations: ASKS.has(command.name) ? [command.name] : [] };
}
