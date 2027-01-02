/**
 * A whole address in the editor, as what stands behind the base path. Nothing of its scheme or host is ever used: what
 * is sent goes to the configured address.
 */
import { notSent } from "./errors";

const ORIGIN = /^https?:\/\/[^/?#\\]*/i;

const ELSEWHERE =
  "This address is not the one of this connection. Write what stands behind the base path, such as /studies?PatientName=...";

export const isAddress = (text: string): boolean => ORIGIN.test(text);

const withoutOrigin = (address: string): string => address.replace(ORIGIN, "");

/** The origin of an address in the one way a URL writes it, or undefined for none or for one with a user in it. */
function originOf(address: string): string | undefined {
  const [written] = ORIGIN.exec(address) ?? [];
  if (written === undefined || written.includes("@") || !URL.canParse(written)) return undefined;
  return new URL(written).origin;
}

/** What stands behind the base path in `text`, where `address` is the connection's own, without an end slash. */
export function pastedRest(text: string, address: string): string {
  const [path, base] = [withoutOrigin(text), withoutOrigin(address)];
  const rest = path.slice(base.length);
  const origin = originOf(text);
  const isOwn = origin !== undefined && origin === originOf(address) && path.startsWith(base);
  if (!isOwn || !/^(?:$|[/?])/.test(rest)) throw notSent(ELSEWHERE);
  return rest;
}
