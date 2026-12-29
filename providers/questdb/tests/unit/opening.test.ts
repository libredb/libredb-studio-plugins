/** What the open reads of the server's settings, in the forms of old and new versions, and what the cautions say. */
import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import type { Send } from "../../src/client";
import { QuestdbError } from "../../src/errors";
import { readSettings, settingsOf } from "../../src/opening";
import { captures, scripted, VERSIONS } from "../helpers/captures";

test.each(VERSIONS)("the settings of QuestDB %s", (version) => {
  const text = captures(version).find(({ route }) => route === "settings")?.text ?? "";
  expect(settingsOf(JSON.parse(text))).toEqual({ version, open: false, takesNoWrites: false });
});

describe("other settings", () => {
  test("those of the oldest servers stand by themselves, and say nothing of writes", () => {
    const settings = { "release.type": "OSS", "release.version": "8.2.0", "acl.enabled": true };
    expect(settingsOf(settings)).toEqual({ version: "8.2.0", open: false, takesNoWrites: false });
  });

  test("an open edition without a sign-in is open, and one that lists no HTTP takes no writes", () => {
    const config = { "release.type": "OSS", "release.version": "10.4.0", "accepting.writes": ["pgwire"] };
    expect(settingsOf({ config })).toEqual({ version: "10.4.0", open: true, takesNoWrites: true });
    expect(settingsOf({ config: { ...config, "release.type": "EE" } }).open).toBe(false);
  });

  test("a version of another form is not repeated", () => {
    expect(settingsOf({ config: { "release.version": "<b>1</b>" } }).version).toBe("of an unknown version");
    expect(settingsOf({ config: { "release.version": "10.5.0-SNAPSHOT" } }).version).toBe("10.5.0-SNAPSHOT");
  });

  test.each([[null], [[]], ["x"], [{}], [{ config: [] }], [{ config: { "release.version": 9 } }]])(
    "%j is no QuestDB",
    (body) => {
      expect(() => settingsOf(body)).toThrow("The answer is not one of QuestDB. Check Host and Port.");
    },
  );
});

test("the open reads the settings and then proves the sign-in", async () => {
  const asked: unknown[] = [];
  const send: Send = async (request) => {
    asked.push(request);
    if (request.route === "settings") return { body: { config: { "release.version": "10.4.0" } }, bytes: 1 };
    throw new QuestdbError("authentication", "No.");
  };
  await expect(readSettings(send)).rejects.toThrow("No.");
  expect(asked).toEqual([{ route: "settings" }, { route: "exec", sql: "SELECT 1" }]);
});

describe("the cautions", () => {
  const WELL = { version: "10.4.0", open: false, takesNoWrites: false };
  const ids = async (settings: Partial<typeof WELL>, { suspended = 0, readOnly = false, validate = 200 } = {}) => {
    const { send } = scripted(() => ({ columns: ["n"], rows: [[suspended]] }));
    const asking: Send = async (request) => {
      if (request.route !== "validate") return send(request);
      if (validate !== 200) throw new QuestdbError("connection", "None.", { status: validate });
      return { body: {}, bytes: 1 };
    };
    return checkCautions(asking, { settings: { ...WELL, ...settings }, readOnly });
  };

  test("a server that is well has none, and one older than the question does not count its tables", async () => {
    expect(await ids({}, { readOnly: true })).toEqual([]);
    const old: Send = () => Promise.reject(new QuestdbError("query", "unknown", { status: 400 }));
    expect(await checkCautions(old, { settings: WELL, readOnly: false })).toEqual([]);
  });

  test("each has its own", async () => {
    const found = await ids(
      { version: "9.0.0", open: true, takesNoWrites: true },
      { suspended: 2, readOnly: true, validate: 404 },
    );
    expect(found.map(({ id }) => id)).toEqual([
      ...["version-not-tested", "no-sign-in", "takes-no-writes", "cannot-check-reads", "suspended-tables"],
    ]);
    // It takes no writes, so nobody changes its data over this port.
    expect(found[1]?.text).toContain("everyone who reaches its port can read its data. Set http.user");
    expect((await ids({ open: true }))[0]?.text).toContain("can read, change and delete its data. Set http.user");
    expect(found.at(-1)?.text).toStartWith("2 tables are suspended: what is written to them waits");
    expect((await ids({}, { suspended: 1 }))[0]?.text).toStartWith("One table is suspended: what is written to it");
    expect(await ids({}, { validate: 404 })).toEqual([]);
    await expect(ids({}, { readOnly: true, validate: 500 })).rejects.toThrow("None.");
  });

  test.each([
    ["9.3.4", false],
    ["9.3.5", true],
    ["9.4.3", true],
    ["10.0.1", true],
    ["10.4.7", true],
    ["10.5.0", false],
    ["10.4.0-rc1", true],
    ["11.0.0", false],
    ["of an unknown version", false],
  ])("the version %s is tested: %p", async (version, tested) => {
    expect((await ids({ version })).length === 0).toBe(tested);
  });
});
