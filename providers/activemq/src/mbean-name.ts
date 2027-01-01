/**
 * A queue's or an address's name as a part of an MBean name, in the spelling each broker registers it under. No name
 * leaves its own part: on Artemis it stands in quotes with every sign escaped that ends or widens one, and on Classic
 * every sign is replaced that could. So a name is never a pattern, and never a second part.
 */
import { BOUNDS, counted } from "./bounds";
import { refusedBeforeSend } from "./errors";

const EMPTY = "A name must not be empty.";
const TOO_LONG = `A name takes at most ${counted(BOUNDS.name)} characters.`;
const NOT_TEXT = "A name takes no NUL and no half of a character.";
const LINE_BREAK = "ActiveMQ Classic has no name with a line break in it.";

function checked(name: string): string {
  if (name === "") throw refusedBeforeSend(EMPTY);
  if (name.length > BOUNDS.name) throw refusedBeforeSend(TOO_LONG);
  if (name.includes("\0") || !name.isWellFormed()) throw refusedBeforeSend(NOT_TEXT);
  return name;
}

/** The name in quotes, as Artemis writes the value of every part. */
export const artemisName = (name: string): string =>
  `"${checked(name)
    .replace(/[\\"*?]/g, "\\$&")
    .replaceAll("\n", "\\n")}"`;

/** The name as Classic writes it: several names of queues may have one spelling here. */
export function classicName(name: string): string {
  if (/[\n\r]/.test(name)) throw refusedBeforeSend(LINE_BREAK);
  return checked(name)
    .replace(/[:,'"]/g, "_")
    .replaceAll("?", "&qmark;")
    .replaceAll("=", "&amp;")
    .replaceAll("*", "&ast;");
}
