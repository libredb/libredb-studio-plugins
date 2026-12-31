/**
 * The container discovery function of Redis and its compatible servers, for the function table's slot
 * `/discovery/connection`: Studio calls it on its server for a container its manifest's discovery recognised as KeyDB,
 * Redis, Valkey, Dragonfly, FalkorDB or Redict, handing it the keys `REDIS_PASSWORD`, `VALKEY_EXTRA_FLAGS`,
 * `KEYDB_PASSWORD`, `DFLY_requirepass`, `VALKEY_ARGS` and `REDIS_ARGS` that hold a value, and the variable holding the
 * password a `--requirepass` command line gives (its literal value, or a `$NAME` or `${NAME}` reference) where it is
 * one of them, and connects the fields it answers on the discovered host and port 6379, the manifest's default, on
 * database 0.
 *
 * It ports Studio's legacy detection and mapping of these services (`detectEngine`, `redisPasswordOf` and
 * `valkeyPasswordOf` in src/lib/seed/discovery-fingerprint.ts at 460ba88b4). Each server takes its password from
 * another place, and a server started with none takes no password:
 * - Redis: the variable holding the password its command line gives; the official image ignores `REDIS_PASSWORD`
 *   itself, so an image CapRover built holding that key is Redis only where its command line gives that password, and is
 *   answered not matched otherwise.
 * - Valkey: the token after `--requirepass` in `VALKEY_EXTRA_FLAGS` (`valkeyPasswordOf`).
 * - KeyDB: `KEYDB_PASSWORD`. Dragonfly: `DFLY_requirepass`, the one spelling its image reads.
 * - FalkorDB: the token after `--requirepass` in `VALKEY_ARGS`, or in `REDIS_ARGS` where the first is blank.
 * - Redict: as Redis, the variable holding the password its command line gives.
 */
import type { DiscoveredConnection, DiscoveredContainer } from "@libredb/provider-sdk/calls";

/**
 * The password in Valkey's VALKEY_EXTRA_FLAGS: the token after --requirepass, up to the next blank, as written. The
 * official image expands the variable unquoted (`exec "$@" $VALKEY_EXTRA_FLAGS`), so the shell splits it on blanks and
 * removes no quotes: a quote is part of the password valkey-server enforces (measured on valkey/valkey:8.0.1-alpine),
 * and a value with a blank in it cannot be set at all.
 */
export function valkeyPasswordOf(flags: string): string | undefined {
  const match = /(?:^|\s)--requirepass\s+(\S+)/.exec(flags);
  return match === null ? undefined : match[1];
}

/** The password the container's server was started with, by its variant, or none. */
function passwordOf({ variant, env, commandPasswordVariable }: DiscoveredContainer): string | undefined {
  switch (variant) {
    case "Valkey": {
      const flags = env.VALKEY_EXTRA_FLAGS;
      return flags === undefined ? undefined : valkeyPasswordOf(flags);
    }
    case "KeyDB":
      return env.KEYDB_PASSWORD;
    case "Dragonfly":
      return env.DFLY_requirepass;
    case "FalkorDB": {
      // The image expands the variable unquoted, as Valkey's does. Measured on 6.4.2 and 6.4.2-redis: it takes the
      // variable of the server it holds, and the other one only where that is blank, never both. A tag without a suffix
      // holds Valkey, so VALKEY_ARGS comes first; on a `-redis` tag with both set the password can be the other one.
      const args = env.VALKEY_ARGS?.trim() ? env.VALKEY_ARGS : env.REDIS_ARGS;
      return args === undefined ? undefined : valkeyPasswordOf(args);
    }
    default:
      // Redis and Redict: the name of the variable holding the password the command line gives, never the value itself.
      return commandPasswordVariable === null ? undefined : env[commandPasswordVariable];
  }
}

/** The connection of a discovered Redis-family container, or that a built image is none of them. */
export function discoveredConnection(container: DiscoveredContainer): DiscoveredConnection {
  if (container.variant === "Redis" && container.matchedBy === "env" && container.commandPasswordVariable === null) {
    return { kind: "not-matched" };
  }
  const password = passwordOf(container);
  return { kind: "connection", fields: password === undefined ? { database: "0" } : { password, database: "0" } };
}
