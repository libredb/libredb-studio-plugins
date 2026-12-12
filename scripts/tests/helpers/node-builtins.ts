/**
 * The built-in modules a package of this repository may import: Node.js's list as libredb-studio commits it, less the
 * names a later Node.js release Studio runs on no longer serves, so every admitted name is a built-in of every Node.js
 * release a package is loaded on. Studio's admission judges a package's import record by this same list and never by
 * the running runtime's own check, so `bun`, `ws` and `undici`, which Bun serves as built-ins, are undeclared names.
 *
 * `NODE_BUILTIN_MODULES` is `builtinModules` of `node:module` on Node.js 24.0.0, the release the root package.json's
 * `engines.node` names as its floor, kept in the order it sorts to; package-imports.test.ts holds it to a spawned
 * Node.js of that major. Every name of it that does not start with `node:` is also a built-in in its `node:` form.
 * `NODE_BUILTINS_DROPPED_LATER` names the floor's names Node.js 26, the release libredb-studio's images run, no longer
 * serves, refused in both forms.
 * Copied from libredb-studio's src/lib/provider-host/node-builtins.ts at 5422b92b1; change both together.
 */

/** Node.js 24.0.0's `builtinModules`, sorted. */
export const NODE_BUILTIN_MODULES: readonly string[] = Object.freeze([
  "_http_agent",
  "_http_client",
  "_http_common",
  "_http_incoming",
  "_http_outgoing",
  "_http_server",
  "_stream_duplex",
  "_stream_passthrough",
  "_stream_readable",
  "_stream_transform",
  "_stream_wrap",
  "_stream_writable",
  "_tls_common",
  "_tls_wrap",
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "module",
  "net",
  "node:sea",
  "node:sqlite",
  "node:test",
  "node:test/reporters",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

/** The names of the list that Node.js 26, the images' release, no longer serves, refused bare and as `node:`. */
const NODE_BUILTINS_DROPPED_LATER: readonly string[] = Object.freeze([
  "_stream_duplex",
  "_stream_passthrough",
  "_stream_readable",
  "_stream_transform",
  "_stream_wrap",
  "_stream_writable",
]);

/** The prefix Node.js serves every built-in under. */
const NODE_PREFIX = "node:";

/** The list less `NODE_BUILTINS_DROPPED_LATER`: the names every Node.js release a package is loaded on serves. */
const SERVED = NODE_BUILTIN_MODULES.filter((name) => !NODE_BUILTINS_DROPPED_LATER.includes(name));

/** Every admitted name: each name of `SERVED`, and the `node:` form of each name of it with no prefix. */
const ADMITTED: ReadonlySet<string> = new Set([
  ...SERVED,
  ...SERVED.filter((name) => !name.startsWith(NODE_PREFIX)).map((name) => `${NODE_PREFIX}${name}`),
]);

/** Whether `specifier` names a built-in of Node.js's list as Studio commits it, in a form the host admits. */
export function isNodeBuiltin(specifier: string): boolean {
  return ADMITTED.has(specifier);
}
