/** What an open reads, and what Test Connection says of a connection that works. */
import { describe, expect, test } from "bun:test";
import { type Checked, checkCautions } from "../../src/cautions";
import { CratedbError } from "../../src/errors";
import { readFacts } from "../../src/opening";
import { scripted } from "../helpers/captures";

const HEAD = ["version text", "name text", "schema text"];
const opening = (version: unknown, name: unknown = "ann", schema: unknown = "doc") =>
  readFacts(scripted(() => [HEAD, [[version, name, schema]]]).send);

describe("the facts", () => {
  test.each([
    ["CrateDB 6.5.4 (built 0a1b2c3/NA, Linux 7.0 amd64, OpenJDK)", "6.5.4"],
    ["CrateDB 5.10.16", "5.10.16"],
    ["CrateDB 6.6.0-SNAPSHOT (built x)", "6.6.0-SNAPSHOT"],
  ])("%j", async (text, version) => {
    expect(await opening(text)).toEqual({ version, user: "ann", schema: "doc" });
  });

  test.each<readonly [version: unknown, name?: unknown, schema?: unknown]>([
    ["PostgreSQL 16.1"],
    ["CrateDB"],
    ["CrateDB six"],
    ["CrateDB 6.5.4<script>"],
    [6.5],
    ["CrateDB 6.5.4", null],
    ["CrateDB 6.5.4", "ann", null],
  ])("%j %j %j is not CrateDB", async (version, name, schema) => {
    await expect(opening(version, name, schema)).rejects.toThrow(
      "The answer is not one of CrateDB. Check Host and Port.",
    );
  });
});

describe("the cautions", () => {
  const CHECKED: Checked = {
    facts: { version: "6.5.4", user: "ann", schema: "doc" },
    readOnly: false,
    hasProof: true,
    schema: undefined,
    filtered: (text) => text,
  };
  const cautions = async (checked: Partial<Checked> = {}, refused: RegExp = /^$/, code = 4045) => {
    const { send } = scripted((sql) => (sql.includes("schemata") ? [["name text"], [["doc"]]] : [["one integer"], []]));
    const found = await checkCautions(
      (request) =>
        refused.test(request.sql)
          ? Promise.reject(new CratedbError("query", "unknown", { status: 404, code }))
          : send(request),
      { ...CHECKED, ...checked },
    );
    return found;
  };
  const ids = async (...rest: Parameters<typeof cautions>) => (await cautions(...rest)).map(({ id }) => id);

  test("are none for a tested version, a password and the rights that are needed", async () => {
    expect(await ids()).toEqual([]);
    expect(await ids({ schema: "doc", readOnly: true })).toEqual([]);
  });

  test("name who was let in without a password", async () => {
    const [caution] = await cautions({ hasProof: false });
    expect(caution?.id).toBe("no-password");
    expect(caution?.text).toBe(
      "This server let this connection in as ann without a password. Whoever reaches it from the same address is let in too: have auth.host_based ask every user for one.",
    );
  });

  test("say that the superuser may write, on a read-only connection alone", async () => {
    const facts = { ...CHECKED.facts, user: "crate" };
    expect(await ids({ facts, readOnly: true })).toEqual(["superuser"]);
    expect(await ids({ facts })).toEqual([]);
  });

  test.each([
    ...["5.9.13", "5.1.0", "4.8.4", "6.6.0", "6.6.0-SNAPSHOT", "7.0.1", "6.10.0"].map((each) => [each, true] as const),
    ...["5.10.0", "5.10.16", "5.11.2", "6.0.0", "6.5.4", "6.5.99"].map((each) => [each, false] as const),
  ])("of version %s: %p", async (version, isNamed) => {
    const found = await cautions({ facts: { ...CHECKED.facts, version } });
    expect(found.map(({ id }) => id)).toEqual(isNamed ? ["version-not-tested"] : []);
    if (isNamed) expect(found[0]?.text).toContain(`is CrateDB ${version}. `);
  });

  test("name the right that is missing for either table, and another failure is told", async () => {
    expect(await cautions({}, /sys\.jobs/)).toEqual([
      {
        id: "state-not-readable",
        text: "This user may not read sys.jobs, so a cancel cannot end a statement on the server. GRANT DQL ON TABLE sys.jobs lets it; a user who is no superuser sees only its own statements there.",
      },
    ]);
    expect(await cautions({}, /sys\.health/, 4011)).toEqual([
      {
        id: "state-not-readable",
        text: "This user may not read sys.health, so a read that leaves out missing partitions is not noticed. GRANT DQL ON TABLE sys.health lets it.",
      },
    ]);
    expect((await cautions({}, /sys\.(?:jobs|health)/))[0]?.text).toBe(
      "This user may not read sys.jobs and sys.health, so a cancel cannot end a statement on the server, and a read that leaves out missing partitions is not noticed. GRANT DQL ON TABLE sys.jobs, sys.health lets it; a user who is no superuser sees only its own statements there.",
    );
    await expect(cautions({}, /sys\.health/, 5000)).rejects.toThrow("unknown");
  });

  test("name a schema this user does not see", async () => {
    const [caution] = await cautions({ schema: "nope\u202e" });
    expect(caution).toEqual({
      id: "schema-not-visible",
      text: "This user sees no table in the schema nope\\u202e.",
    });
  });

  test("hold no name that repeats the password", async () => {
    const filtered = (text: string): string => text.replaceAll("made-up", "(withheld)");
    const facts = { ...CHECKED.facts, user: "a-made-up" };
    const found = await cautions({ facts, hasProof: false, schema: "b-made-up", filtered });
    expect(found.map(({ id }) => id)).toEqual(["no-password", "schema-not-visible"]);
    for (const { text } of found) expect(text).toContain("-(withheld)");
  });
});
