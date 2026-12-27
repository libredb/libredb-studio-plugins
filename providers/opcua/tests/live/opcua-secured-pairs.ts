/**
 * Every secured pair of mode and policy the OPC UA fixture offers, each opened as a session through the package's own
 * bridge and read once, against a server the client library's authors did not write.
 *
 * The other live checks open sessions on `None` alone, and a release of the client library that checks more of a secure
 * channel or of CreateSession can refuse a server it opened before, which only a secured session shows. Each pair
 * starts from an empty trust list: the first open must be refused with BadCertificateUntrusted, and the second, once the
 * server's certificate is moved into `trusted/certs`, must read the server's clock.
 *
 * Prints one line per pair and `SECURED_PAIRS_OK <count>`, and exits 1 on any pair that does not open or when the
 * server offers no secured pair at all. Run from providers/opcua: `bun run live:secured-pairs <endpoint URL>`.
 */
import "../../src/wire";
import { mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpcuaSessionOptions } from "../../src/connection-options";
import { OPCUA_LIBRARY_BRIDGE, openLibrarySession } from "../../src/library";
import { readEndpointUrl } from "../../src/security";
import { passThroughEgress } from "../helpers/egress";

const endpointUrl = process.argv[2] ?? process.env.LIBREDB_OPCUA_LIVE_URL;
if (endpointUrl === undefined || endpointUrl === "") {
  console.error("Name the endpoint URL as the first argument or in LIBREDB_OPCUA_LIVE_URL; nothing was dialled.");
  process.exit(1);
}

const { host, port } = readEndpointUrl(endpointUrl);
const scratch = mkdtempSync(join(tmpdir(), "opcua-secured-pairs-"));

function dial(over: Pick<OpcuaSessionOptions, "mode"> & Partial<OpcuaSessionOptions>): OpcuaSessionOptions {
  const pkiRoot = mkdtempSync(join(scratch, "pki-"));
  return {
    endpointUrl: endpointUrl as string,
    host,
    port,
    identity: "anonymous",
    pkiRoot,
    tunnelled: false,
    egress: passThroughEgress(),
    ...over,
  };
}

/** What a pair answered: undefined when it was refused untrusted and then read, and otherwise what went wrong. */
async function problemOf(options: OpcuaSessionOptions): Promise<string | undefined> {
  const untrusted = await openLibrarySession(options).then(
    async (session) => {
      // Closed first: a session left open keeps the process alive, and the failure would only show as a hang.
      await session.close();
      return "it opened with an empty trust list";
    },
    (error: Error) => (error.message.includes("BadCertificateUntrusted") ? undefined : error.message),
  );
  if (untrusted !== undefined) return untrusted;
  const rejected = join(options.pkiRoot, "rejected");
  for (const file of readdirSync(rejected)) {
    renameSync(join(rejected, file), join(options.pkiRoot, "trusted", "certs", file));
  }
  try {
    const session = await openLibrarySession(options);
    try {
      const [clock] = await session.read(["i=2258"]);
      return clock?.statusCode === "Good" ? undefined : `the clock's read answered ${clock?.statusCode}`;
    } finally {
      await session.close();
    }
  } catch (error) {
    return (error as Error).message;
  }
}

let opened = 0;
try {
  for (const { securityMode, securityPolicyUri } of await OPCUA_LIBRARY_BRIDGE.readEndpoints(dial({ mode: "None" }))) {
    if (securityMode === "None") continue;
    const pair = `${securityMode} ${securityPolicyUri}`;
    const problem = await problemOf(
      dial({ mode: securityMode as OpcuaSessionOptions["mode"], policyUri: securityPolicyUri }),
    );
    console.log(problem === undefined ? `PASS ${pair}` : `FAIL ${pair}: ${problem}`);
    if (problem === undefined) opened += 1;
    else process.exitCode = 1;
  }
  if (opened === 0) {
    console.error(`the server at ${endpointUrl} opened no secured session`);
    process.exitCode = 1;
  } else if (process.exitCode === undefined) {
    console.log(`SECURED_PAIRS_OK ${opened}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
