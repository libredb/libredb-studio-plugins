/**
 * The cursor of the Keys panel: `azc:1:<scope>:<place>`, the place where the service's list goes on and a digest of
 * what is listed. A cursor crosses the browser and holds no secret and no authority: what is listed is read from the
 * request each time, and the digest only holds a place to the list it is of.
 */
import { createHash } from "node:crypto";

/** What one walk lists. */
export interface Scope {
  /** Undefined where the containers are listed. */
  readonly container: string | undefined;
  readonly prefix: string;
  readonly level: boolean;
}

const SPELLING = "azc:1:";
const CURSOR_MAX = 12_288;
const PARTS = /^([A-Za-z0-9_-]{43}):([A-Za-z0-9_-]+)$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const digestOf = ({ container, prefix, level }: Scope): string =>
  createHash("sha256")
    .update(JSON.stringify([container ?? null, prefix, level]))
    .digest("base64url");

/** The cursor of `place`, undefined where it is longer than one may be. */
export function writeCursor(scope: Scope, place: string): string | undefined {
  const text = `${SPELLING}${digestOf(scope)}:${Buffer.from(place, "utf8").toString("base64url")}`;
  return text.length > CURSOR_MAX ? undefined : text;
}

/** The place a cursor holds: undefined for a text this module did not write, null for one of another walk. */
export function readCursor(scope: Scope, text: string): string | null | undefined {
  if (text.length > CURSOR_MAX || !text.startsWith(SPELLING)) return undefined;
  const [, digest, written] = PARTS.exec(text.slice(SPELLING.length)) ?? [];
  if (digest === undefined || written === undefined) return undefined;
  const bytes = Buffer.from(written, "base64url");
  if (bytes.toString("base64url") !== written) return undefined;
  if (digest !== digestOf(scope)) return null;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}
