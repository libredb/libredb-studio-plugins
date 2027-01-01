/**
 * The properties a sender gave a message, as one JSON text. Both brokers answer them in one list for each type of JMS.
 * The text is written here and not made of an object, which would put names of digits first and hold a name once.
 */
import { numbersAsTexts } from "@libredb/provider-sdk/values";
import { isObject, type JsonObject } from "./answer";
import { notBridge } from "./errors";
import { byCodePoint } from "./values";

const LISTS = ["Byte", "Short", "Int", "Long", "Float", "Double", "Boolean", "String"].map(
  (type) => `${type}Properties`,
);

/** The properties of `message` without those that have a column of their own, undefined where there is none. */
export function propertiesOf(message: JsonObject, ownColumn: ReadonlySet<string> = new Set()): string | undefined {
  const entries = LISTS.flatMap((list) => {
    const members = message[list];
    if (members === undefined || members === null) return [];
    if (!isObject(members)) throw notBridge();
    return Object.entries(members).filter(([name]) => !ownColumn.has(name));
  });
  if (entries.length === 0) return undefined;
  const written = entries
    .toSorted(([a], [b]) => byCodePoint(a, b))
    .map(([name, value]) => `${JSON.stringify(name)}:${JSON.stringify(numbersAsTexts(value))}`);
  return `{${written.join(",")}}`;
}
