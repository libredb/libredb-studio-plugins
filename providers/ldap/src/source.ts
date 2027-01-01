/**
 * The source of what the key browser and the tree show: an entry as LDIF (RFC 2849), with its operational attributes,
 * and a class or an attribute as the schema defines it.
 */
import { applySourceBound, type ObjectSourceDocument, SOURCE_CHARACTER_LIMIT } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import type { Reader } from "./client";
import { isHash } from "./closed";
import { NotAName, parseDn } from "./dn";
import { dnOf } from "./entry-keys";
import { LdapError, refusedBeforeSend } from "./errors";
import { EVERY_ENTRY } from "./filter";
import type { Entry } from "./messages";
import { NOT_THIS_ENTRY } from "./notices";
import { definitionOf } from "./objects";
import type { SchemaHolder } from "./schema";
import { readFew } from "./search";
import { shownSentence } from "./shown";

const LANGUAGE = "plaintext";
/** What LDIF writes as it is: no sign beyond ASCII, no end of a line, and none of the signs that mean something in front. */
const SAFE = /^(?:[\x01-\x09\x0b\x0c\x0e-\x1f!-9;=-\x7f][\x01-\x09\x0b\x0c\x0e-\x7f]*)?$/;

function lineOf(name: string, value: Buffer): string {
  const text = value.toString("latin1");
  return SAFE.test(text) && !text.endsWith(" ") ? `${name}: ${text}` : `${name}:: ${value.toString("base64")}`;
}

/** The lines of one attribute. A value that is too long is cut, which the line behind it says. */
function linesOf(name: string, values: readonly Buffer[]): readonly string[] {
  return values.flatMap((value) => {
    if (isHash(value.toString("latin1", 0, 64))) return [`# ${name}: withheld, a password hash`];
    if (value.length <= BOUNDS.sourceValueBytes) return [lineOf(name, value)];
    const cut = `# cut: the first 256 KiB of ${value.length.toLocaleString("en-US")} bytes`;
    return [lineOf(name, value.subarray(0, BOUNDS.sourceValueBytes)), cut];
  });
}

function ldifOf({ dn, attributes, withheld }: Entry): string {
  const lines = [lineOf("dn", Buffer.from(dn, "utf8"))];
  let length = 0;
  const all = [
    ...attributes.map(({ name, values }) => ({ name: shownSentence(name), values })),
    ...withheld.map((name) => ({ name: shownSentence(name), values: undefined })),
  ].sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
  for (const { name, values } of all) {
    for (const line of values === undefined ? [`# ${name}: withheld`] : linesOf(name, values)) {
      lines.push(line);
      length += line.length + 1;
    }
    // What stands behind the bound of a source is not written at all.
    if (length > SOURCE_CHARACTER_LIMIT) break;
  }
  return `${lines.join("\n")}\n`;
}

async function readEntry(reader: Reader, key: string): Promise<string> {
  const dn = dnOf(key);
  try {
    if (parseDn(dn).length === 0) throw new NotAName("It is empty.", 0);
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    throw refusedBeforeSend("This key names no entry. Nothing was sent.");
  }
  const { entries, cut } = await readFew(reader, {
    base: dn,
    scope: "base",
    filter: EVERY_ENTRY.bytes,
    attributes: ["*", "+"],
    showsReferrals: true,
  });
  const [entry] = entries;
  if (entry === undefined)
    throw new LdapError("query", cut !== undefined && "bound" in cut ? cut.bound.message : NOT_THIS_ENTRY);
  return ldifOf(entry);
}

export async function readSource(
  reader: Reader,
  schema: SchemaHolder,
  path: readonly string[],
  kind: string,
): Promise<ObjectSourceDocument> {
  if (kind === "entry") {
    const [key = "", ...rest] = path;
    if (rest.length > 0) throw refusedBeforeSend("An entry is named by its key alone. Nothing was sent.");
    const text = applySourceBound(await readEntry(reader, key), SOURCE_CHARACTER_LIMIT);
    const part = { id: "entry", label: "Entry", language: LANGUAGE, form: "partial", origin: "rendered" } as const;
    return { path, kind, parts: [{ ...part, ...text }] };
  }
  const text = applySourceBound(await definitionOf(schema, reader, kind, path), SOURCE_CHARACTER_LIMIT);
  const part = {
    id: "definition",
    label: "Definition",
    language: LANGUAGE,
    form: "complete",
    origin: "stored",
  } as const;
  return { path, kind, parts: [{ ...part, ...text }] };
}
