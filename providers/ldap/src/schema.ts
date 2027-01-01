/**
 * The schema of a server: its object classes and attribute types, each by its name. One search brings both lists, and
 * the session keeps them for a while.
 */
import type { ColumnSchema } from "@libredb/provider-sdk/calls";
import { BOUNDS } from "./bounds";
import { settled, type Reader } from "./client";
import { isClosed } from "./closed";
import { type Definition, parseDefinition } from "./definitions";
import { LdapError } from "./errors";
import { equals } from "./filter";
import { type Root, textsOf } from "./root";
import { readFew } from "./search";
import { shownSentence } from "./shown";

export type SchemaKind = "object_class" | "attribute_type";

interface Listed {
  readonly name: string;
  /** As the server wrote it. */
  readonly text: string;
}

export interface Schema {
  /** The names of a kind in their order. */
  names(kind: SchemaKind): readonly string[];
  definition(kind: SchemaKind, name: string): string | undefined;
  /** The columns the entries of a class have: its own attributes and those of the classes above it. */
  columns(objectClass: string): readonly ColumnSchema[];
  hasAttribute(name: string): boolean;
  /** Whether the server states a rule for parts of a value, or states no rules at all. */
  takesParts(name: string): boolean;
}

/** Values of these syntaxes are bytes: a certificate, a photo, octets and a fax (RFC 4517). */
const BINARY: ReadonlySet<string> = new Set(
  ["40", "28", "8", "5"].map((number) => `1.3.6.1.4.1.1466.115.121.1.${number}`),
);

/** The classes, or the attributes, that are followed above one of them. */
const MAX_ABOVE = 100;

const byName = (one: Listed, other: Listed): number => {
  const [a, b] = [one.name.toLowerCase(), other.name.toLowerCase()];
  return a < b ? -1 : a > b ? 1 : 0;
};

class Definitions {
  readonly #byName = new Map<string, Listed>();
  readonly #read = new Map<string, Definition | undefined>();
  readonly listed: readonly Listed[];

  constructor(texts: readonly string[]) {
    const all: Listed[] = [];
    for (const text of texts) {
      const read = parseDefinition(text);
      // One that does not read goes by the first word of it, so that it is there and can be looked at.
      const names = read?.names.length ? read.names : [read?.number ?? /[^\s()]+/.exec(text)?.[0] ?? ""];
      const free = [...names, read?.number ?? ""].find((name) => name !== "" && !this.#byName.has(name.toLowerCase()));
      if (free === undefined) continue;
      const entry = { name: shownSentence(free), text };
      all.push(entry);
      for (const name of [...names, read?.number ?? "", entry.name]) {
        const key = name.toLowerCase();
        if (key !== "" && !this.#byName.has(key)) this.#byName.set(key, entry);
      }
    }
    this.listed = all.sort(byName);
  }

  text(name: string): string | undefined {
    return this.#byName.get(name.toLowerCase())?.text;
  }

  read(name: string): Definition | undefined {
    const text = this.text(name);
    if (text === undefined) return undefined;
    if (!this.#read.has(text)) this.#read.set(text, parseDefinition(text));
    return this.#read.get(text);
  }

  /** The definition of `name` and of each one above it. */
  withThoseAbove(name: string): readonly Definition[] {
    const found: Definition[] = [];
    const seen = new Set<string>();
    const open = [name];
    for (let at = 0; at < open.length && found.length < MAX_ABOVE; at += 1) {
      const read = this.read(open[at] as string);
      if (read === undefined || seen.has(read.number)) continue;
      seen.add(read.number);
      found.push(read);
      for (const above of read.fields.get("SUP") ?? []) open.push(above);
    }
    return found;
  }
}

function schemaOf(classes: readonly string[], attributes: readonly string[]): Schema {
  const objectClass = new Definitions(classes);
  const attributeType = new Definitions(attributes);
  const kinds = { object_class: objectClass, attribute_type: attributeType };
  const statesRules = attributes.some((text) => parseDefinition(text)?.fields.has("SUBSTR") === true);

  /** What `name` or the nearest attribute above it states behind `word`. */
  const inherited = (name: string, word: string): string | undefined =>
    attributeType
      .withThoseAbove(name)
      .find(({ fields }) => fields.has(word))
      ?.fields.get(word)?.[0];

  function typeOf(name: string): string {
    if (isClosed(name)) return "withheld";
    const syntax = inherited(name, "SYNTAX")?.replace(/\{[0-9]*\}$/, "");
    if (syntax !== undefined && BINARY.has(syntax)) return "binary";
    return attributeType.read(name)?.fields.has("SINGLE-VALUE") === true ? "text" : "json";
  }

  return {
    names: (kind) => kinds[kind].listed.map(({ name }) => name),
    definition: (kind, name) => kinds[kind].text(name),
    columns(name) {
      const all = objectClass.withThoseAbove(name);
      const columns = new Map<string, ColumnSchema>([
        ["dn", { name: "dn", type: "text", nullable: false, isPrimary: true }],
      ]);
      for (const word of ["MUST", "MAY"]) {
        for (const attribute of all.flatMap(({ fields }) => fields.get(word) ?? [])) {
          const key = attribute.toLowerCase();
          if (columns.has(key)) continue;
          const shown = shownSentence(attribute);
          columns.set(key, { name: shown, type: typeOf(attribute), nullable: word === "MAY", isPrimary: false });
        }
      }
      return [...columns.values()];
    },
    hasAttribute: (name) => attributeType.text(name) !== undefined,
    takesParts: (name) => !statesRules || inherited(name, "SUBSTR") !== undefined,
  };
}

export type SchemaReading = { readonly schema: Schema } | { readonly unavailable: string };

export interface SchemaHolder {
  /** The schema, or why there is none to read. */
  read(reader: Reader): Promise<SchemaReading>;
  /** The schema where it can be had, for what is only said beside an answer. */
  known(reader: Reader): Promise<Schema | undefined>;
}

const NO_SCHEMA = "The server names no schema.";
const NOT_READ = "This sign-in may not read the schema.";

export function createSchemaHolder(root: Root, keptMs: number = BOUNDS.schemaKeptMs): SchemaHolder {
  let kept: { readonly schema: Schema; readonly until: number } | undefined;
  let out: Promise<unknown> | undefined;

  async function readOnce(reader: Reader, base: string): Promise<SchemaReading> {
    try {
      const { entries } = await readFew(reader, {
        base,
        scope: "base",
        filter: equals("objectClass", "subschema"),
        attributes: ["objectClasses", "attributeTypes"],
      });
      const [entry] = entries;
      const [classes, attributes] = [textsOf(entry, "objectClasses"), textsOf(entry, "attributeTypes")];
      if (classes.length + attributes.length === 0) return { unavailable: NOT_READ };
      const schema = schemaOf(classes, attributes);
      kept = { schema, until: Date.now() + keptMs };
      return { schema };
    } catch (error) {
      // A refusal of the server is an answer; a connection that failed is none.
      if (error instanceof LdapError && error.facts.code !== undefined) return { unavailable: NOT_READ };
      throw error;
    }
  }

  const holder: SchemaHolder = {
    async read(reader) {
      if (root.schema === undefined) return { unavailable: NO_SCHEMA };
      // Calls that come together read it once.
      if (out !== undefined) await settled(out, reader.wait());
      if (kept !== undefined && Date.now() < kept.until) return { schema: kept.schema };
      const reading = readOnce(reader, root.schema);
      out = reading;
      try {
        return await reading;
      } finally {
        if (out === reading) out = undefined;
      }
    },
    async known(reader) {
      try {
        const reading = await holder.read(reader);
        return "schema" in reading ? reading.schema : undefined;
      } catch (error) {
        if (!(error instanceof LdapError)) throw error;
        return undefined;
      }
    },
  };
  return holder;
}
