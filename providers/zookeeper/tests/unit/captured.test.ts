/** Every call Studio makes, answered as each release answered it, which comes to the same on all of them. */
import { describe, expect, test } from "bun:test";
import { CAPTURED_VERSIONS, captured, everyCall, keyOf } from "../helpers/captured";
import { session } from "../helpers/session";
import { reply } from "../helpers/zookeeper-server";

type Told = Record<string, Record<string, unknown>>;

const SESSION = new Set(["auth", "sasl", "ping", "close"]);

async function told(version: string): Promise<Told> {
  const { state, answers } = captured(version);
  const { provider, handle } = await session({
    state,
    answers: (sent) => {
      if (SESSION.has(sent.name)) return "usual";
      const known = answers[keyOf(sent)];
      if (known === undefined) throw new Error(`nothing was captured for ${keyOf(sent)}`);
      return reply(sent.xid, known.code, Buffer.from(known.record, "hex"));
    },
  });
  return (await everyCall(provider, handle)) as Told;
}

const rowsOf = (of: Told, name: string) => of[name]?.rows as Record<string, unknown>[];

describe.each(CAPTURED_VERSIONS)("ZooKeeper %s", (version) => {
  test("refuses what this sign-in may not and what does not fit, each in words", async () => {
    const calls = await told(version);
    const refused = Object.entries(calls).filter(([, answer]) => typeof answer === "string");
    expect(Object.fromEntries(refused) as Record<string, unknown>).toEqual({
      "get /none": "The node /none does not exist.",
      "get /mixed/closed": "This sign-in may not read /mixed/closed.",
      "getAcl /mixed/closed": "This sign-in may not read the access list of /mixed/closed.",
      "create /app/config x": "The node /app/config exists already.",
      "create /none/a x": "The parent of /none/a does not exist.",
      "create /app/live/a x": "The parent is an ephemeral node, which takes no children.",
      "create /mixed/closed/a x": "This sign-in may not create below /mixed/closed.",
      "create /app/a x auth::cdrwa":
        "The server refused the access list: an entry is wrong, or auth is used without a sign-in.",
      "set /mixed/closed x": "This sign-in may not change /mixed/closed.",
      "set -v 7 /app/config x": "The node /app/config has another version than 7. Read it again. Nothing was changed.",
      "setAcl /mixed/closed world:anyone:r": "This sign-in may not change the access list of /mixed/closed.",
      "setAcl -v 7 /app/config world:anyone:r":
        "The node /app/config has another version than 7. Read it again. Nothing was changed.",
      "delete /app": "The node /app has children. Delete them first.",
      "delete /zookeeper": "The server refused the arguments. The root and /zookeeper cannot be deleted.",
      "delete -v 7 /app/config": "The node /app/config has another version than 7. Read it again. Nothing was changed.",
      "delete /mixed/closed/a": "This sign-in may not delete below /mixed/closed.",
      "source /mixed/closed": "This sign-in may not read /mixed/closed.",
    });
  });

  test("shows each form of value, name and right", async () => {
    const calls = await told(version);
    expect(rowsOf(calls, "ls --data /app").map(({ name, value, encoding }) => [name, value, encoding])).toEqual([
      ["bytes", "AP/+AQ==", "base64"],
      ["config", '{"limit":10,"id":9007199254740993}', "utf8"],
      ["empty", "", "empty"],
      ["live", "here", "utf8"],
      ["text", "grüße, 世界", "utf8"],
    ]);
    expect(rowsOf(calls, "ls --data /names").every(({ name, value }) => name === value)).toBe(true);
    expect(rowsOf(calls, "ls --data /mixed").map(({ name, value, access }) => [name, value, access])).toEqual([
      ["closed", null, "no READ"],
      ["open", "for all", null],
    ]);
    expect(rowsOf(calls, "getAcl /listed")).toEqual([
      { scheme: "world", id: "anyone", permissions: "r" },
      { scheme: "digest", id: "ann", permissions: "cdrwa" },
      { scheme: "ip", id: "127.0.0.1", permissions: "cr" },
    ]);
    expect(rowsOf(calls, "getAllChildrenNumber /app")).toEqual([{ path: "/app", descendants: 5 }]);
    expect(JSON.stringify(calls)).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  });

  test("states its version, and a level with its folders", async () => {
    const calls = await told(version);
    expect(calls.health).toMatchObject({ description: `ZooKeeper ${version}` });
    expect(calls.overview).toMatchObject({ overview: { version } });
    expect(calls.check).toMatchObject({ cautions: [{ id: "no-sign-in" }] });
    expect(calls["keys /app/"]).toMatchObject({
      keys: ["/app/bytes", "/app/config", "/app/empty", "/app/live", "/app/text"],
      types: { "/app/live": "ephemeral", "/app/text": "node" },
      cursor: "0",
    });
    expect(calls["keys /mixed/"]).toMatchObject({
      types: { "/mixed/closed": "no READ", "/mixed/open": "node" },
    });
  });
});
