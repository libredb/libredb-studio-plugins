/**
 * The live check of TLS: the package's built bundle against a server with a certificate made for the run, under Bun and
 * under Node.js. Like live-checks.ts it imports nothing of the package but the bundle, takes a JSON file, prints one
 * line for each check and exits with 1 when one failed.
 */
import { lookup as resolve } from "node:dns";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
type Loose = any;

const input = JSON.parse(readFileSync(process.argv[2] as string, "utf8")) as Loose;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
let failed = 0;

async function answerOf(tls: object | undefined): Promise<string> {
  const context = {
    deadline: Date.now() + 10_000,
    signal: AbortSignal.timeout(10_000),
    env: { get: () => undefined },
    socketEgress: { lookup: () => (host: string, options: Loose, callback: Loose) => resolve(host, options, callback) },
  };
  try {
    const { handle, serverVersion } = await record.impl.open({
      ...context,
      engine: "surrealdb",
      connectionId: "live",
      connection: { host: "127.0.0.1", port: input.port, user: input.user, password: input.password },
      ...(tls === undefined ? {} : { tls }),
      egress: { blocksPrivateHosts: false, source: "default" },
      trust: { certificates: [] },
      policy: {
        readOnly: true,
        sendsStatements: true,
        allowExternalFileAccess: false,
        refuseWrites: true,
        managed: false,
        literalSeedFile: false,
      },
    });
    await record.impl.close(handle, context);
    return `opened ${serverVersion}`;
  } catch (error) {
    return (error as Error).message;
  }
}

const cases: readonly (readonly [string, object | undefined, string])[] = [
  ["a certificate whose CA is given", { mode: "verify-full", caCert: input.ca }, `opened ${input.version}`],
  ["a certificate of another CA", { mode: "verify-full", caCert: input.otherCa }, "Paste the CA that signed it"],
  ["a certificate of a CA nobody gave", { mode: "verify-full" }, "Paste the CA that signed it"],
  ["plain text to a port of TLS", undefined, "whether the server expects TLS"],
];
console.log(`TLS of SurrealDB ${input.version} with ${process.versions.bun === undefined ? "Node.js" : "Bun"}`);
for (const [name, tls, words] of cases) {
  // oxlint-disable-next-line no-await-in-loop -- one connection after the other.
  const answer = await answerOf(tls);
  const right = answer.includes(words);
  if (!right) failed += 1;
  console.log(`${right ? "ok  " : "FAIL"}  ${name}: ${answer}`);
}
process.exit(failed === 0 ? 0 : 1);
