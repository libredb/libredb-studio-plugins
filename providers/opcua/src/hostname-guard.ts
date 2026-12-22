/**
 * One guard over `dns.lookupService`, installed before the OPC UA library is imported (#1677).
 *
 * WHY A PRODUCT NEEDS THIS AND NOT ONLY A TEST. `node-opcua-hostname` calls `prepareFQDN()` at
 * module scope and does not await it. Inside that call:
 *
 *     dns.lookup(os.hostname(), { hints: dns.ADDRCONFIG }, (err, ip) => {
 *       dns.lookupService(ip, 0, (err2, fqdn) => …);   // <- throws, synchronously, in a callback
 *     });
 *
 * `dns.lookupService` REJECTS AN ADDRESS THAT IS NOT AN IP ADDRESS TEXT (`null`, `undefined`, a number, an empty or
 * non-IP text) by throwing `ERR_INVALID_ARG_TYPE` or `ERR_INVALID_ARG_VALUE` rather than calling back with it, and of
 * those only `null` can come from `dns.lookup`. That throw happens inside the outer callback, where the library's own
 * `try { await promisify(fqdn)() } catch {}` cannot see it. `dns.lookup` answers exactly that when the host name is
 * EMPTY: on Node 24 and on Bun 1.5 it calls back with no error and a `null` address (Node's deprecated DEP0118 support
 * for a falsy host name), so on a host whose kernel host name is empty, importing the library ends the process
 * (measured with `os.hostname()` answering `""`: Node 24.24.0 and Bun 1.5.0 exited 1 on the uncaught
 * `ERR_INVALID_ARG_TYPE`, on a path no caller of ours is on the stack for). Node 26 throws from `dns.lookup` itself for
 * that name, inside the library's promisified call, which rejects and falls back without the guard.
 *
 * Any other answer `dns.lookup` can give is an IP address, and no shape of one throws on Node 24.24.0, Node 26.15.0 or
 * Bun 1.5.0: IPv4, IPv6, IPv4-mapped IPv6 and IPv6 with a zone index all call back (measured 2026-12-22). The guard
 * was written for the zone index: Bun 1.4 threw `ERR_INVALID_ARG_VALUE` for `fe80::18aa:2794:76e0:ef24%15`, the
 * address it resolved the development host's name to, and no supported runtime does any longer.
 *
 * So this file turns that one throw into the error callback the library already handles: it falls
 * back to `os.hostname()`, which is what it does for every other lookup failure. Nothing else
 * changes - a valid address behaves exactly as before, and the wrapper is installed once.
 *
 * It is a module of its own, and `wire.ts`, the driver chunk's entry, imports it FIRST, before the library bridge,
 * because ES modules are evaluated in import order: a guard installed in the same file as the library import would run
 * too late. The bundle keeps that order inside the chunk.
 *
 * WHAT IT TOUCHES, STATED PLAINLY. `dns.lookupService` is a platform function, so the wrapper is
 * process-wide from the moment an OPC UA connection is opened: every other caller in the process
 * gets the same behaviour, which is an invalid address answered as an error rather than thrown. No
 * valid input behaves differently, nothing else is patched, and `dns.promises.lookupService` is
 * left alone because the library does not use it - a promise-returning call already rejects rather
 * than throwing into the event loop.
 */
import dns from "node:dns";

/** Marks the wrapper, so a second import does not wrap the wrapper. */
const GUARDED = Symbol.for("libredb.opcua.lookupServiceGuard");

type LookupService = typeof dns.lookupService;

function install(): void {
  const original = dns.lookupService as LookupService & { [GUARDED]?: true };
  if (original[GUARDED] === true) return;

  const guarded = ((address: string, port: number, callback: (...args: unknown[]) => void) => {
    try {
      return (original as (a: string, p: number, c: (...args: unknown[]) => void) => void)(address, port, callback);
    } catch (error) {
      // The caller is inside another callback, so the answer has to arrive the same way its
      // successful answers do: asynchronously, as an error, never as a throw up the event loop.
      queueMicrotask(() => callback(error));
      return undefined;
    }
  }) as LookupService & { [GUARDED]?: true };
  guarded[GUARDED] = true;

  dns.lookupService = guarded;
}

install();

/** Whether the guard is in place, which its test asserts rather than inferring from behaviour. */
export function lookupServiceIsGuarded(): boolean {
  return (dns.lookupService as LookupService & { [GUARDED]?: true })[GUARDED] === true;
}
