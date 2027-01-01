/**
 * What the package takes of a catalog's configuration: the prefix of its addresses, the separator of its namespaces and
 * whether it lists views. Every other member is dropped unread. An address among them, such as `uri` or
 * `oauth2-server-uri`, would send a secret where the connection does not say.
 *
 * The prefix and the separator go into a path, so each is held to the characters a path may have.
 */
import { isObject, type JsonObject, memberOf } from "./answer";
import { notIceberg } from "./errors";
import type { Catalog } from "./requests";
import { encoded } from "./requests";

export interface CatalogConfig extends Catalog {
  /** Whether the catalog lists views: it says so, or says nothing of its routes. */
  readonly listsViews: boolean;
}

const MAX_PREFIX = 2_048;
const LIST_VIEWS = "GET /v1/{prefix}/namespaces/{namespace}/views";
const SEPARATOR = "%1F";

/** `text` with its escapes in capitals, and every character a path cannot have encoded. */
export function asPath(text: string): string {
  return text.replace(/%[0-9A-Fa-f]{2}|[^A-Za-z0-9._~/-]/gu, (found) =>
    /^%[0-9A-Fa-f]{2}$/.test(found) ? found.toUpperCase() : encoded(found),
  );
}

/** Whether a path of `text` stays below the one before it, also for a server that reads an encoded separator as one. */
export function isPlainPath(text: string): boolean {
  const climbs = text.split(/\/|%2F|\\|%5C/i).some((part) => /^(?:\.|%2E){1,2}$/i.test(part));
  return !climbs && text.split("/").every((part) => part !== "");
}

function prefixOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length > MAX_PREFIX || !value.isWellFormed()) throw notIceberg();
  const prefix = asPath(value.replace(/^\//, "").replace(/\/$/, ""));
  if (prefix === "") return undefined;
  if (!isPlainPath(prefix)) throw notIceberg();
  return prefix;
}

function separatorOf(value: unknown): string {
  if (value === undefined || value === null) return SEPARATOR;
  if (typeof value !== "string" || !value.isWellFormed()) throw notIceberg();
  const separator = asPath(value);
  // One to three characters, each that is not plain written as `%` and two digits.
  if (!/^(?:%[0-9A-F]{2}|[A-Za-z0-9._~-]){1,3}$/.test(separator)) throw notIceberg();
  try {
    decodeURIComponent(separator);
  } catch {
    throw notIceberg();
  }
  return separator;
}

export function configIn(body: unknown): CatalogConfig {
  if (!isObject(body)) throw notIceberg();
  const defaults = memberOf(body, "defaults");
  const overrides = memberOf(body, "overrides");
  // A catalog states both, or an older one leaves out the one that is empty. Something else has neither.
  const stated = [defaults, overrides].filter((each): each is JsonObject => isObject(each));
  if (stated.length === 0) throw notIceberg();
  const said = (name: string): unknown => memberOf(overrides, name) ?? memberOf(defaults, name);
  const endpoints = memberOf(body, "endpoints");
  return {
    prefix: prefixOf(said("prefix")),
    separator: separatorOf(said("namespace-separator")),
    listsViews: !Array.isArray(endpoints) || endpoints.includes(LIST_VIEWS),
  };
}
