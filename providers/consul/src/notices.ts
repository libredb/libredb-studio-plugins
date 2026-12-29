/** What a result or a list is told with, in one place, since the editor and the Keys panel say some of it alike. */
import type { Whole } from "./client";

export const NO_TOKEN = "No ACL token was given, and Consul does not say then what it leaves out.";
export const CUT = "Values were cut at 256 KiB.";
export const STALE = "Answered by any server, so it may be behind the leader.";
export const DENIED = "Some keys may not be read by this token.";
export const NO_TEXT = "Some keys have names that are no text, and Studio cannot read them.";
export const HOLDS_TOKEN = "Some values hold the ACL token of this connection, and are not shown.";
export const TOO_LARGE = "Some values are larger than 32 MiB, the most one request may take, and are not shown.";
export const NOT_COUNTED = "Consul does not say how many keys there were.";
export const LEADING_SLASH = "The consul command leaves out a / in front of a key, and here it is a part of it.";
export const NO_SERVICE = "No service has this name, or it may not be read.";
export const NO_NODE = "No node has this name, it has no checks, or it may not be read.";

/** What a list that is not known to be whole is told with. */
export function wholeNotice(whole: Whole): readonly string[] {
  if (whole === "yes") return [];
  return [whole === "no" ? "This token may not read everything, so the list is not whole." : NO_TOKEN];
}
