/**
 * That the package reads and never writes: every call it offers, and every example of its document, over a server that
 * records the tag of each request. Nothing but a sign-in, a search, the two extended requests that change nothing and
 * the end of a connection arrives there.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { LDAP_FUNCTIONS } from "../../src/functions";
import { BASE, type DirectoryEntry } from "../helpers/ldap-server";
import { SIGN_IN } from "../helpers/line";
import { SUBSCHEMA } from "../helpers/schema";
import { callContext } from "../helpers/served";
import { session } from "../helpers/session";
import { makeTlsMaterial } from "../helpers/tls-material";

const DOCUMENT = readFileSync(path.join(import.meta.dir, "..", "..", "docs", "ldap.md"), "utf8");
const EXAMPLES = [...DOCUMENT.matchAll(/^```bash\n([^]*?)^```$/gm)].flatMap(([, text = ""]) =>
  text.split("\n").filter((line) => line.startsWith("ldapsearch")),
);

const entries: readonly DirectoryEntry[] = [
  { dn: BASE, attributes: { objectClass: ["domain"] } },
  { dn: `ou=people,${BASE}`, attributes: { objectClass: ["organizationalUnit"] } },
  { dn: `uid=a,ou=people,${BASE}`, attributes: { objectClass: ["person"], uid: ["a"], cn: ["Ada"] } },
  SUBSCHEMA,
];

test("the document has examples", () => {
  expect(EXAMPLES.length).toBeGreaterThan(5);
});

test("nothing that changes a directory is sent, whatever is called", async () => {
  const { ca, server: pair } = makeTlsMaterial();
  const { server, provider, handle, run, scan, close } = await session(
    { entries, tls: { ...pair, starts: true } },
    { connection: { ...SIGN_IN, tlsStart: "starttls", database: BASE }, tls: { mode: "verify-full", caCert: ca } },
  );
  const key = `${BASE}/ou=people/uid=a`;
  const { ldapEntryRequest, ldapRowAction } = LDAP_FUNCTIONS.ldap;
  const written = [
    ldapEntryRequest([key]),
    ldapEntryRequest(["person"]),
    ...["read", "children", "operational"].map((action) => ldapRowAction([key], action)),
    ldapRowAction(["person"], "entries"),
  ];
  for (const text of [...EXAMPLES, ...written]) {
    // What an example asks for need not be there; what is sent is what counts.
    // oxlint-disable-next-line no-await-in-loop -- one run after the other.
    await run(text).catch((error: Error) => expect(error.message).toStartWith("There is no entry"));
  }
  await scan({});
  await scan({ pattern: `${BASE}/` });
  await scan({ pattern: `${BASE}/ou=people/uid=a` });
  const { health, monitoring, testConnection, objects } = provider;
  await health?.(handle, callContext());
  await monitoring?.panel?.(handle, { panel: "overview" } as never, callContext());
  await testConnection?.check?.(handle, callContext());
  await objects?.source?.(handle, { path: [key], kind: "entry" }, callContext());
  for (const request of [
    { action: "count", container: [] },
    { action: "list", container: [], kind: "object_class" },
    { action: "describe", path: ["person"], kind: "object_class" },
    { action: "describeMany", container: [], kind: "object_class" },
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- one call after the other.
    await objects?.tree?.(handle, request as never, callContext());
  }
  await close();
  expect(new Set(server.requests.map(({ tag }) => tag))).toEqual(new Set([0x60, 0x63, 0x77]));
  expect(new Set(server.names())).toEqual(new Set(["startTls", "bind", "search", "whoAmI"]));
});
