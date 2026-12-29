/**
 * The refusal of a connection that would cross the network without TLS, checked before any socket is opened.
 *
 * The rule is Studio's for every engine that carries a secret, and the package states its own copy, since it imports
 * nothing of Studio's: a connection over no TLS is refused unless the host is this machine, an SSH tunnel carries it, or
 * the user ticked "Connect without TLS". The sign-in never sends the password, but whoever reads it can try passwords
 * against it, and the statements and rows after it are plain.
 *
 * The loopback check reads the address with the URL parser rather than node:net, so only `dial.ts` imports a socket
 * module: a URL host in brackets is an IPv6 address the parser accepted and wrote in its one compressed spelling, so
 * `::1` and an IPv4-mapped `127.0.0.0/8` address each have one form to compare.
 */

/** An IPv4 octet as Node's `isIP` reads one: 0 to 255, no leading zero. */
const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const IPV4_LOOPBACK = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
/** `::ffff:127.x.y.z` as the URL parser writes it: the mapped address's two groups in hexadecimal. */
const MAPPED_LOOPBACK = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;

/**
 * The host of an IPv6 address as the URL parser writes it, or undefined for anything that is not one. A zone index
 * (`%lo`), which the URL parser refuses and Node's `isIP` accepts, names an interface and not another address, so it is
 * left out of the comparison.
 */
function urlIPv6(address: string): string | undefined {
  if (!address.includes(":")) return undefined;
  try {
    return new URL(`http://[${address.replace(/%.*$/, "")}]/`).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Whether a host is this machine: an address in the loopback networks, bare or IPv4-mapped, or the exact name
 * `localhost` in any case, and nothing else. Brackets around an IPv6 literal are stripped first.
 */
export function isLoopbackHost(host: string): boolean {
  const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (address.toLowerCase() === "localhost") return true;
  if (IPV4_LOOPBACK.test(address)) return true;
  const ipv6 = urlIPv6(address);
  return ipv6 === "[::1]" || (ipv6 !== undefined && MAPPED_LOOPBACK.test(ipv6));
}

/**
 * Whether a connection would travel in the clear to a host that is not this machine, without the reader's consent.
 * `tls` is whether the connection's SSL mode encrypts, `tunnelled` whether Studio carries the connection through an
 * SSH tunnel, and `host` the host as the connection names it.
 */
export function plaintextRefused(connection: {
  readonly host: string;
  readonly tunnelled: boolean;
  readonly tls: boolean;
  /** Whether the reader ticked "Connect without TLS". */
  readonly consented: boolean;
}): boolean {
  const { host, tunnelled, tls, consented } = connection;
  return !(tls || tunnelled || consented || isLoopbackHost(host));
}
