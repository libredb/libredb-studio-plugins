/** Health, the overview and the cautions, with a server that says all of itself, a part or nothing. */
import { describe, expect, test } from "bun:test";
import { type Entry, Nodes } from "../helpers/nodes";
import { callContext, type Opening, refusalOf, SIGN_IN } from "../helpers/served";
import { session } from "../helpers/session";
import { reply, type Script, STATE } from "../helpers/zookeeper-server";

const CLOSED: readonly Entry[] = [[30, "world", "anyone"]];

async function asked(script: Script = {}, opening: Opening = {}) {
  const open = await session(script, opening);
  const { provider, handle } = open;
  return {
    open,
    health: () => provider.health?.(handle, callContext()),
    overview: async () => {
      const answer = await provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
      if (answer === undefined || !("overview" in answer)) throw new Error("the overview is not served");
      return answer.overview;
    },
    cautions: async () =>
      (await provider.testConnection?.check?.(handle, callContext()))?.cautions.map(({ id, text }) => [id, text]),
  };
}

describe("health", () => {
  test("is a round trip and the version", async () => {
    const health = await (await asked()).health();
    expect(health).toMatchObject({ description: "ZooKeeper 3.10.0", databaseSize: "N/A" });
    expect(health?.roundTripMs).toBeNumber();
  });

  test("is there where the root may not be read, and where the server does not state itself", async () => {
    const nodes = new Nodes().plant("/", { access: CLOSED });
    expect(await (await asked({ nodes, state: "" })).health()).toMatchObject({ description: "ZooKeeper" });
  });

  test("fails with the connection", async () => {
    let calls = 0;
    const { health } = await asked({
      answers: ({ name }) => (name === "exists" && (calls += 1) > 1 ? "close" : "usual"),
    });
    expect((await refusalOf(health())).message).toBe("The server closed the connection.");
  });
});

describe("the overview", () => {
  test("holds the figures of the server, and those of the session", async () => {
    const overview = await (await asked()).overview();
    expect(overview).toMatchObject({
      version: "3.10.0",
      uptime: "N/A",
      activeConnections: 1,
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 5,
      indexCount: 0,
    });
    expect(overview.metrics?.map(({ id, value }) => [id, value]).slice(0, -1)).toEqual([
      ["mode", "standalone"],
      ["latency-avg", 1.1818],
      ["latency-max", 11],
      ["outstanding", 0],
      ["received", 64],
      ["sent", 63],
      ["zxid", "0x1f"],
      ["session-timeout", 15_000],
    ]);
    expect(overview.metrics?.at(-1)?.id).toBe("round-trip");
    const timed = overview.metrics?.filter(({ unit }) => unit === "milliseconds").map(({ label }) => label);
    expect(timed).toEqual(["Average latency", "Longest latency", "Session timeout", "Round trip"]);
  });

  test("is there without them where the server does not state itself", async () => {
    const { open, overview } = await asked({ state: "", nodes: new Nodes().plant("/a").plant("/a/b") });
    const { version, tableCount, metrics } = await overview();
    expect([version, tableCount, metrics?.map(({ id }) => id)]).toEqual([
      "unknown",
      3,
      ["session-timeout", "round-trip"],
    ]);
    expect(open.asked()).toEqual(["exists", "count"]);
  });
});

describe("the cautions", () => {
  const ANYBODY = ["no-sign-in", "No sign-in was given. Studio has the rights that access lists give to everyone."];
  const ids = async (script?: Script, opening?: Opening) =>
    (await (await asked(script, opening)).cautions())?.map(([id]) => id);
  const stating = (version: string): Script => ({ state: STATE.replace("3.10.0-", `${version}-`) });

  test("say that there was no sign-in, and that a password of Digest is not checked", async () => {
    expect(await (await asked()).cautions()).toEqual([ANYBODY]);
    expect(await (await asked({}, { connection: SIGN_IN })).cautions()).toEqual([
      ["password-not-checked", "ZooKeeper does not check a digest password. A wrong one shows only as missing rights."],
    ]);
  });

  test("say nothing of a sign-in that was checked", async () => {
    const sasl = { [SIGN_IN.user]: SIGN_IN.password };
    expect(await ids({ sasl }, { connection: { ...SIGN_IN, signIn: "sasl" } })).toEqual([]);
  });

  test("name the super user, whose password was checked", async () => {
    const nodes = new Nodes();
    nodes.identities = [...nodes.identities, ["super", ""]];
    expect(await (await asked({ nodes }, { connection: SIGN_IN })).cautions()).toEqual([
      ["super-user", "This sign-in is the super user: no access list holds for it."],
    ]);
  });

  test("name a root that may not be read", async () => {
    const nodes = new Nodes().plant("/", { access: CLOSED });
    expect((await (await asked({ nodes })).cautions())?.at(-1)).toEqual([
      "root-not-read",
      "This sign-in may not read /, so the Keys panel cannot list it. Write the path of a node in the editor.",
    ]);
  });

  test.each([
    ["3.8.0", []],
    ["3.9.7", []],
    ["3.10.4", []],
    ["3.7.2", ["version-not-tested"]],
    ["3.11.0", ["version-not-tested"]],
    ["4.8.0", ["version-not-tested"]],
  ])("of the version %s", async (version, expected) => {
    expect(await ids(stating(version))).toEqual([...expected, "no-sign-in"]);
  });

  test("of a version that is not stated or not tested, in words", async () => {
    expect((await (await asked({ state: "" })).cautions())?.[0]).toEqual([
      "version-unknown",
      "The server did not state its version.",
    ]);
    expect((await (await asked(stating("3.7.2"))).cautions())?.[0]?.[1]).toBe(
      "This server is ZooKeeper 3.7.2. The provider has been tested with 3.8.8, 3.9.7 and 3.10.0.",
    );
  });

  test("write nothing to the server", async () => {
    const { open, cautions } = await asked();
    await cautions();
    expect(open.asked()).toEqual(["exists", "whoami"]);
  });

  test("fail with the first request that fails otherwise", async () => {
    const { cautions } = await asked({ answers: ({ name, xid }) => (name === "whoami" ? reply(xid, -6) : "usual") });
    expect(await refusalOf(cautions())).toMatchObject({ kind: "database" });
  });
});
