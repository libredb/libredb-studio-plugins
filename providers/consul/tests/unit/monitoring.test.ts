/** Health, the overview and Test Connection, with each request refused in turn, and an open that is refused in part. */
import { describe, expect, test } from "bun:test";
import { aboutVersion } from "../../src/cautions";
import { type ConsulServer, consulServer, type TakeOver } from "../helpers/consul-server";
import { TOKEN } from "../helpers/credentials";
import { callContext, openContext, refusalOf, served } from "../helpers/served";
import { type Fixture, session } from "../helpers/session";

const DENIED = { status: 403, body: "Permission denied: token lacks permission" };
const NOBODY = "The datacenter has no leader now, so it answers only reads with -stale.";
const only =
  (part: string, answer: object): TakeOver =>
  ({ path }) =>
    path.includes(part) ? answer : undefined;

interface Overview {
  readonly tableCount: number;
  readonly metrics: readonly { readonly id: string; readonly value: unknown }[];
}

const opened = async (fixture: Fixture = {}) => {
  const open = await session(fixture);
  const { provider, handle } = open;
  return {
    ...open,
    health: async () => provider.health?.(handle, callContext()),
    overview: async (): Promise<Overview> => {
      const answer = await provider.monitoring?.panel?.(handle, { panel: "overview" }, callContext());
      return (answer as { overview: Overview }).overview;
    },
    cautions: async () => (await provider.testConnection?.check?.(handle, callContext()))?.cautions ?? [],
  };
};
const figures = ({ metrics }: Overview) => Object.fromEntries(metrics.map(({ id, value }) => [id, value]));

describe("health", () => {
  test("is one request for the leader", async () => {
    const { health, asked } = await opened();
    expect(await health()).toMatchObject({ description: "Consul 2.1.1", databaseSize: "N/A" });
    expect(asked()).toEqual(["GET /v1/status/leader"]);
  });

  test("without a leader fails", async () => {
    const { health } = await opened({ take: () => ({ body: '""' }) });
    expect(await refusalOf(health())).toEqual({ kind: "database", message: NOBODY });
  });
});

describe("the overview", () => {
  test("is the server's own figures", async () => {
    const { overview } = await opened();
    const answer = await overview();
    expect(answer).toMatchObject({ version: "2.1.1", tableCount: 2, uptime: "N/A" });
    expect(figures(answer)).toEqual({
      leader: "10.1.1.1:8300",
      servers: 1,
      nodes: 1,
      instances: 3,
      critical: 1,
      healthy: "yes",
      "failure-tolerance": 1,
    });
  });

  test("leaves out what this token may not read, and what is not of this datacenter", async () => {
    const operator = await opened({ take: only("/operator/", DENIED) });
    expect(Object.keys(figures(await operator.overview()))).toEqual(["leader", "servers", "critical"]);
    const other = await opened({ connection: { database: "dc2" } });
    expect(figures(await other.overview())).not.toHaveProperty("nodes");
    const nothing = await opened({ take: () => DENIED });
    expect((await refusalOf(nothing.overview())).kind).toBe("permission");
  });

  test("leaves out the checks whose output holds the token", async () => {
    const held = await opened({
      take: only("/health/state/", { body: [{ CheckID: "c", Status: "critical", Output: TOKEN }] }),
    });
    const answer = await held.overview();
    expect(figures(answer)).not.toHaveProperty("critical");
    expect(answer.tableCount).toBe(2);
  });

  test("shows the leader as one line, with what reorders it written out", async () => {
    const { overview } = await opened({ take: only("/leader", { body: '"10.1.1.1\\u202e:8300"' }) });
    expect(figures(await overview()).leader).toBe("10.1.1.1\\u202e:8300");
  });

  test("without a leader asks for nothing that needs one", async () => {
    const { overview, asked } = await opened({ take: only("/leader", { body: '""' }) });
    expect(figures(await overview())).toEqual({ leader: "none", servers: 1, critical: 1 });
    expect(asked().filter((target) => target.includes("operator"))).toEqual([]);
  });

  test("tells servers that are not healthy", async () => {
    const { overview } = await opened({
      take: only("autopilot", { status: 429, body: { Healthy: false, FailureTolerance: 0, Servers: [] } }),
    });
    expect(figures(await overview())).toMatchObject({ healthy: "no", "failure-tolerance": 0 });
  });
});

describe("Test Connection", () => {
  const ids = async (fixture?: Fixture) => (await (await opened(fixture)).cautions()).map(({ id }) => id);
  const NO_TOKEN = { connection: { password: "" } };

  test("has nothing to say of a server it was tested with, and writes nothing", async () => {
    const { cautions, server } = await opened();
    expect(await cautions()).toEqual([]);
    expect(server.writes()).toBe(0);
  });

  test("tells what the token does not reach", async () => {
    expect(await ids({ take: only("/v1/kv/", DENIED) })).toEqual(["not-all-readable"]);
    expect(await ids({ take: only("/services", DENIED) })).toEqual(["not-all-readable"]);
    const filtered = { body: {}, headers: { "x-consul-results-filtered-by-acls": "true" } };
    expect(await ids({ take: only("/services", filtered) })).toEqual(["not-all-readable"]);
    expect(await ids({ take: only("/services", { body: { web: [TOKEN] } }) })).toEqual([]);
  });

  test("tells an agent that takes no PUT from here, in the words of a read", async () => {
    const open = await opened({ take: only("/txn", { status: 403, body: "Access is restricted" }) });
    const [caution] = await open.cautions();
    expect(caution?.id).toBe("values-not-reached");
    expect(caution?.text).toBe((await refusalOf(open.run("kv get a"))).message);
  });

  test("tells what no token means, by what the agent does without a rule", async () => {
    expect(await ids(NO_TOKEN)).toEqual(["open-by-default"]);
    const denies = { "x-consul-default-acl-policy": "deny" };
    expect(await ids({ ...NO_TOKEN, take: only("/services", { body: {}, headers: denies }) })).toEqual(["no-token"]);
  });

  test("tells that there is no leader", async () => {
    expect(await ids({ take: only("/leader", { body: '""' }) })).toEqual(["no-leader"]);
  });

  test("tells a version nobody tried", () => {
    const of = (version: string | undefined) => aboutVersion(version).map(({ id }) => id);
    for (const version of ["1.21.0", "1.22.3", "2.0.4", "2.1.9"]) expect(of(version)).toEqual([]);
    for (const version of ["1.20.6", "0.9.1", "2.2.0", "3.0.0", "x"])
      expect(of(version)).toEqual(["version-not-tested"]);
    expect(of("1.21.5+ent")).toEqual(["enterprise-not-tested"]);
    expect(of(undefined)).toEqual(["version-unknown"]);
  });
});

describe("an open", () => {
  const opening = async (take: ConsulServer["take"]) => {
    const server = await consulServer();
    server.take = take;
    const provider = served();
    try {
      const { handle, serverVersion } = await provider.open(openContext(server.port));
      await provider.close(handle, callContext());
      return serverVersion;
    } finally {
      await server.close();
    }
  };
  const BLOCKED = { status: 403, body: "Endpoint is blocked by agent configuration" };

  test("stands where one of its two routes is closed, and not where both are", async () => {
    expect(await opening(only("/version", BLOCKED))).toBeUndefined();
    expect(await opening(only("/service/", BLOCKED))).toBe("2.1.1");
    expect((await refusalOf(opening(() => BLOCKED))).kind).toBe("permission");
  });

  test("stands where a check of the servers repeats the token", async () => {
    expect(await opening(only("/service/", { body: [{ Checks: [{ Output: TOKEN }] }] }))).toBe("2.1.1");
  });

  test("fails for a token the server does not know, and for a datacenter it cannot reach", async () => {
    const unknown = only("/service/", { status: 403, body: "ACL not found" });
    expect((await refusalOf(opening(unknown))).kind).toBe("authentication");
    const nowhere = only("/service/", { status: 500, body: "No path to datacenter" });
    expect((await refusalOf(opening(nowhere))).kind).toBe("connection");
  });
});
