/**
 * The refusal of a connection whose password would cross the network without TLS, checked before any socket is opened.
 * The rule is Studio's for every engine that carries a secret: it travels in the clear only to this machine, through an
 * SSH tunnel Studio opened, or with the user's consent in the dialog.
 *
 * The loopback check reads the address with the URL parser, so the package names no socket module.
 */

/** An IPv4 octet: 0 to 255, no leading zero. */
const OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const IPV4_LOOPBACK = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);
/** `::ffff:127.x.y.z` as the URL parser writes it: the mapped address's two groups in hexadecimal. */
const MAPPED_LOOPBACK = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;

/**
 * Whether a host in URL form (lower case, an IPv6 address in brackets, as the SDK's `httpOrigin` answers it) is this
 * machine: an address of the loopback networks, bare or mapped into IPv6, or the name `localhost`, and nothing else.
 */
export function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || IPV4_LOOPBACK.test(host)) return true;
  if (!host.startsWith("[")) return false;
  const written = new URL(`http://${host}/`).hostname;
  return written === "[::1]" || MAPPED_LOOPBACK.test(written);
}

/** Whether a password would travel in the clear to `host` with nothing that allows it. */
export function plaintextRefused(connection: {
  readonly host: string;
  readonly tls: boolean;
  readonly tunnelled: boolean;
  readonly consented: boolean;
  readonly hasPassword: boolean;
}): boolean {
  const { host, tls, tunnelled, consented, hasPassword } = connection;
  return hasPassword && !tls && !tunnelled && !consented && !isLoopbackHost(host);
}
