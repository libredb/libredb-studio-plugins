/** Every call Studio makes, answered as each release answered it, which comes to the same on all of them. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CAPTURED_VERSIONS, captured, everyCall, keyOf, type Who } from "../helpers/captured";
import { type ConsulServer, consulServer } from "../helpers/consul-server";
import { callContext, openContext, served } from "../helpers/served";

type Told = Record<string, Record<string, unknown>>;

let server: ConsulServer;
beforeEach(async () => {
  server = await consulServer();
});
afterEach(() => server.close());

async function told(version: string, who: Who): Promise<Told> {
  const answers = captured(version)[who];
  server.take = (request) => {
    const known = answers[keyOf(request)];
    if (known === undefined) throw new Error(`nothing was captured for ${request.target}`);
    return known;
  };
  const provider = served();
  const connection: Record<string, string> = who === "nobody" ? { password: "" } : {};
  const { handle } = await provider.open(openContext(server.port, { connection }));
  try {
    return (await everyCall(provider, handle, who)) as Told;
  } finally {
    await provider.close(handle, callContext());
  }
}

const rowsOf = (of: Told, name: string) => of[name]?.rows as Record<string, unknown>[];
const refusalsIn = (calls: Told) =>
  Object.fromEntries(Object.entries(calls).filter(([, answer]) => typeof answer === "string")) as Record<
    string,
    unknown
  >;
const NOT_WHOLE = "This token may not read everything, so the list is not whole.";

describe.each(CAPTURED_VERSIONS)("Consul %s", (version) => {
  test("a token that reads everything is refused nothing", async () => {
    const calls = await told(version, "reader");
    const odd = "kv get -keys 'odd/a b'";
    // The oldest release lists no prefix with a space in it, and the others do.
    expect(refusalsIn(calls)).toEqual(
      version === "1.21.5"
        ? {
            [odd]:
              "This version of Consul lists only prefixes of letters, digits and , _ . / - ? & =. Name a shorter prefix, or read the key with kv get.",
          }
        : {},
    );
    if (version !== "1.21.5") expect(rowsOf(calls, odd)).toEqual([{ key: "odd/a b" }]);
    expect(rowsOf(calls, "kv get -recurse odd/").map(({ key, value }) => [key, value])).toContainEqual([
      "odd/a//b",
      "odd/a//b",
    ]);
    expect(rowsOf(calls, "kv get -recurse app/").map(({ key, value, flags }) => [key, value, flags])).toEqual([
      ["app/bytes", "AP/+AQ==", 0],
      ["app/config", '{"limit":10,"id":9007199254740993}', 0],
      ["app/empty", "", 0],
      ["app/flags", "x", "18446744073709551615"],
      ["app/secret/x", "nobody's", 0],
      ["app/sub/", "a key named like its folder", 0],
      ["app/sub/c", "3", 0],
      ["app/text", "grüße, 世界", 0],
    ]);
    expect(rowsOf(calls, "health service web")).toMatchObject([
      { id: "web1", address: "10.9.9.9", status: "warning", passing: 1, warning: 1, nodeAddress: "10.1.1.1" },
    ]);
    expect(rowsOf(calls, "catalog nodes").map(({ node }) => node)).toEqual(["main", "n1", "n2"]);
    expect(calls.overview).toMatchObject({ overview: { version, tableCount: 4 } });
    expect(calls.overview).toHaveProperty("overview.metrics.length", 7);
    expect(calls.health).toMatchObject({ description: `Consul ${version}` });
    expect(calls.check).toEqual({ cautions: [] });
    expect(JSON.stringify(calls)).not.toContain("a-secret-setting");
  });

  test("a token for a part reads its part, and is told that it is one", async () => {
    const calls = await told(version, "part");
    const denied = "This token may not read the key";
    expect(refusalsIn(calls)).toEqual({
      "kv get app/secret/x": `${denied} app/secret/x.`,
      "kv get odd/a//b": `${denied} odd/a//b.`,
      ...(version === "1.21.5" ? { "kv get -keys 'odd/a b'": expect.stringContaining("lists only prefixes") } : {}),
      "kv put app/text x": "This token may not write this key.",
      "kv delete app/text": "This token may not delete this key.",
      "kv delete -recurse app/":
        "This token may not delete the keys under this prefix. Every key under the prefix needs the right to write. Nothing was deleted.",
    });
    expect(rowsOf(calls, "kv get -recurse app/")).toHaveLength(7);
    for (const name of ["kv get -recurse app/", "kv get -keys", "catalog nodes", "catalog services"]) {
      expect(calls[name]?.notices).toEqual([NOT_WHOLE]);
    }
    expect(calls["keys of the first level"]).toMatchObject({
      prefixes: ["app/"],
      readOutcome: { scope: "incomplete" },
    });
    expect(calls.check).toMatchObject({ cautions: [{ id: "not-all-readable" }] });
  });

  test("a token that writes a part is refused by the index and outside of it", async () => {
    const refused = refusalsIn(await told(version, "writer"));
    const changed =
      "The key app/text was changed since index 1, or it does not exist. Read it again. Nothing was changed.";
    expect(refused).toMatchObject({
      "kv put -cas -modify-index=1 app/text x": changed,
      "kv delete -cas -modify-index=1 app/text": changed,
      "kv put -cas -modify-index=0 app/text x": "The key app/text exists already. Nothing was changed.",
      "kv put app/secret/x x": "This token may not write this key.",
      "source of a node": "The node n1 does not exist, or it may not be read.",
    });
  });

  test("without a token nothing is told as whole", async () => {
    const calls = await told(version, "nobody");
    expect(calls["kv get -recurse app/"]).toEqual({
      rows: [],
      notices: ["No ACL token was given, and Consul does not say then what it leaves out."],
    });
    expect(calls["keys app/"]).toMatchObject({ readOutcome: { scope: "unknown" } });
    expect(calls.check).toMatchObject({ cautions: [{ id: "no-token" }] });
  });

  test("a token nobody knows opens no connection", async () => {
    await expect(told(version, "unknown")).rejects.toThrow("The server does not know this ACL token");
  });
});
