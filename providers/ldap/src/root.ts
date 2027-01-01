/** What a server tells of itself in its own entry, the one without a name (RFC 4512, section 5.1). */
import type { Reader } from "./client";
import { isWithin, NotAName, parseDn } from "./dn";
import { EVERY_ENTRY } from "./filter";
import type { Attribute, Entry } from "./messages";
import { PAGED_RESULTS } from "./requests";
import { readFew } from "./search";
import { textOf } from "./values";

const ATTRIBUTES = Object.freeze([
  "namingContexts",
  "defaultNamingContext",
  "subschemaSubentry",
  "monitorContext",
  "vendorName",
  "vendorVersion",
  "supportedControl",
  "supportedLDAPVersion",
  "dnsHostName",
  "domainFunctionality",
  "isGlobalCatalogReady",
  "objectClass",
]);

export interface Root {
  readonly contexts: readonly string[];
  readonly defaultContext: string | undefined;
  readonly schema: string | undefined;
  readonly monitor: string | undefined;
  readonly vendor: string | undefined;
  readonly vendorVersion: string | undefined;
  /** The name of a domain controller. */
  readonly hostName: string | undefined;
  /** Whether the server answers page by page, undefined where it names no controls. */
  readonly pages: boolean | undefined;
}

/**
 * Whether `base` stands in one of the naming contexts. The server's own entries, such as its configuration, stand in
 * none of them. A server that names no context leaves it open, and so does one whose name cannot be read.
 */
export function isInContext({ contexts }: Root, base: string): boolean {
  try {
    const name = parseDn(base);
    return contexts.length === 0 || contexts.some((context) => isWithin(name, parseDn(context)));
  } catch (error) {
    if (!(error instanceof NotAName)) throw error;
    return true;
  }
}

/** The texts of `attribute` in `entry`, by its name without case. */
export function textsOf(entry: Entry | undefined, attribute: string): readonly string[] {
  const isAsked = ({ name }: Attribute): boolean => name.toLowerCase() === attribute.toLowerCase();
  const values = entry?.attributes.find(isAsked)?.values ?? [];
  return values.map(textOf).filter((text) => text !== undefined && text !== "") as readonly string[];
}

export async function readRoot(reader: Reader): Promise<Root> {
  const { entries } = await readFew(reader, {
    base: "",
    scope: "base",
    filter: EVERY_ENTRY.bytes,
    attributes: ATTRIBUTES,
  });
  const [entry] = entries;
  const first = (attribute: string): string | undefined => textsOf(entry, attribute)[0];
  const controls = textsOf(entry, "supportedControl");
  return {
    contexts: textsOf(entry, "namingContexts"),
    defaultContext: first("defaultNamingContext"),
    schema: first("subschemaSubentry"),
    monitor: first("monitorContext"),
    vendor: first("vendorName"),
    vendorVersion: first("vendorVersion"),
    hostName: first("dnsHostName"),
    pages: controls.length === 0 ? undefined : controls.includes(PAGED_RESULTS),
  };
}
