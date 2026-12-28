/** How a level is read: by Get where the target can, by Subscribe ONCE where its answer says so, and never past an error. */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_UPDATES } from "../../src/constants";
import {
  elems,
  jsonIetf,
  type Notification,
  type OnceMessage,
  type Script,
  startTarget,
  Status,
  stopTargets,
  SYNC,
  type Update,
} from "../helpers/fake-target";
import { callContext, impl, openOn, refusalOf, rejection } from "../helpers/served";

afterEach(stopTargets);

const HIDDEN = "may be hidden from this account";
const notification = (...update: Update[]): Notification => ({ update });
const leaf = (path: Update["path"], text = "v"): Update => ({ path, val: { string_val: text } });

/** A ONCE that proves the credential at the open and answers `updates` to a read. */
const once =
  (...updates: Update[]): Script["once"] =>
  ({ request }) =>
    request.subscribe.updates_only
      ? [SYNC]
      : [...updates.map((one): OnceMessage => ({ update: notification(one) })), SYNC];

async function session(script: Script) {
  const target = await startTarget(script);
  const handle = await openOn(target.port);
  const scan = (pattern: string, request: { cursor?: string; count?: number } = {}) => {
    const { cursor = "0", count = 500 } = request;
    if (impl.objects?.keyScan === undefined) throw new Error("no key scan");
    return impl.objects.keyScan(handle, { cursor, count, pattern, level: true }, callContext());
  };
  const reads = () => target.received.slice(2).map(({ call }) => call);
  return { handle, target, scan, reads };
}

describe("a level by Get", () => {
  test("asks for every child one level deep and tells folders from keys", async () => {
    const { scan, target, reads } = await session({
      get: () => [
        notification(
          { path: elems("m:top", "m:config"), val: jsonIetf({}) },
          { path: elems("m:top", ["m:item", { name: "b/1" }]), val: jsonIetf({ "m:name": "b/1" }) },
          { path: elems("m:top", ["m:item", { name: "a" }]), val: jsonIetf({ "m:name": "a" }) },
          { path: elems("m:top", "aug:extra"), val: jsonIetf([1, 2]) },
          leaf(elems("m:top", "m:password")),
          leaf(elems("m:other", "x")),
        ),
      ],
    });
    const page = await scan("m:top/");
    expect(page.prefixes).toEqual(["m:top/config/", "m:top/item[name=a]/", "m:top/item[name=b%2F1]/"]);
    // A withheld node is named and is no folder: nothing below it is shown.
    expect(page.keys).toEqual(["m:top/aug:extra", "m:top/password"]);
    expect(page).toMatchObject({ cursor: "0", total: 0 });
    expect(page.readOutcome).toBeUndefined();
    expect(reads()).toEqual(["Get"]);
    const sent = target.received[2]?.request;
    expect(sent.path[0].elem.map(({ name }: { name: string }) => name)).toEqual(["m:top", "*"]);
    expect(sent.extension[0].depth.level).toBe(1);
  });

  test("pages by a mark that only its own level takes, and filters by what is typed", async () => {
    const names = ["a1", "a2", "a3", "b1"];
    const { scan, target } = await session({
      get: ({ request }) => [
        notification(...names.map((name) => leaf({ elem: [...request.path[0].elem.slice(0, -1), { name }] }))),
      ],
    });
    const first = await scan("top/", { count: 2 });
    expect(first.keys).toEqual(["top/a1", "top/a2"]);
    const second = await scan("top/", { count: 2, cursor: first.cursor });
    expect(second).toMatchObject({ keys: ["top/a3", "top/b1"], cursor: "0" });
    expect((await scan("top/a", { count: 2, cursor: first.cursor })).keys).toEqual(["top/a3"]);
    expect((await scan("top/none")).keys).toEqual([]);

    const before = target.received.length;
    const forged = `after:${Buffer.from("top/a1/x").toString("base64url")}`;
    for (const cursor of ["1", "after:", `${first.cursor}=`, forged]) {
      expect(refusalOf(await rejection(scan("top/", { cursor }))).message).toContain("was not written for this level");
    }
    expect(refusalOf(await rejection(scan("other/", { cursor: first.cursor }))).kind).toBe("refused-before-send");
    expect(target.received).toHaveLength(before);
  });

  test("a walk of every key is refused before anything is sent", async () => {
    const { handle, target } = await session({});
    const before = target.received.length;
    const refused = refusalOf(
      await rejection(impl.objects!.keyScan!(handle, { cursor: "0", count: 5 }, callContext())),
    );
    expect(refused).toMatchObject({ kind: "refused-before-send", outcome: "not-sent" });
    expect(target.received).toHaveLength(before);
  });

  test("a list without keys is one name", async () => {
    const entry = { path: elems("top", "event"), val: jsonIetf({ text: "x" }) };
    const { scan } = await session({ get: () => [notification(entry, entry)] });
    expect(await scan("top/")).toMatchObject({ keys: [], prefixes: ["top/event/"] });
  });
});

describe("a level by Subscribe ONCE", () => {
  const updates = [
    leaf(elems("top", ["item", { name: "a" }], "state", "x")),
    leaf(elems("top", "plain")),
    { path: elems("top"), val: jsonIetf({ box: {}, rows: [{ id: 1 }], text: "t" }) },
  ];
  const expected = { keys: ["top/plain", "top/rows", "top/text"], prefixes: ["top/box/", "top/item[name=a]/"] };

  test.each([
    ["UNIMPLEMENTED", new Status(12)],
    ["INVALID_ARGUMENT", new Status(3)],
    ["NOT_FOUND", new Status(5)],
    ["an empty answer", []],
  ])("follows %s", async (_name, answer) => {
    const { scan, reads } = await session({ get: () => answer, once: once(...updates) });
    expect(await scan("top/")).toMatchObject(expected);
    expect(reads()).toEqual(["Get", "Subscribe"]);
  });

  test("is asked for at once after UNIMPLEMENTED", async () => {
    const { scan, reads } = await session({ once: once(...updates) });
    await scan("top/");
    await scan("top/");
    expect(reads()).toEqual(["Get", "Subscribe", "Subscribe"]);
  });

  test("the overview says how the last level was read, whatever answer led there", async () => {
    const leaves = [notification(leaf(elems("top", "plain")))];
    let answer: Status | Notification[] = [];
    const { handle, scan } = await session({ get: () => answer, once: once(...updates) });
    const way = async () => {
      const panel = await impl.monitoring!.panel!(handle, { panel: "overview" }, callContext());
      if (!("overview" in panel)) throw new Error("no overview");
      return panel.overview.metrics?.find(({ id }) => id === "levels")?.value;
    };
    expect(await way()).toBe("None read yet");
    for (const [next, expectedWay] of [
      [new Status(5), "Subscribe ONCE"],
      [leaves, "Get"],
      [[], "Subscribe ONCE"],
    ] as const) {
      answer = next as typeof answer;
      // oxlint-disable-next-line no-await-in-loop -- one level after another on one session.
      await scan("top/");
      // oxlint-disable-next-line no-await-in-loop -- the overview of that level.
      expect(await way()).toBe(expectedWay);
    }
  });

  test.each([
    ["CANCELLED", 1, "query"],
    ["UNKNOWN", 2, "query"],
    ["DEADLINE_EXCEEDED", 4, "timeout"],
    ["PERMISSION_DENIED", 7, "query"],
    ["RESOURCE_EXHAUSTED", 8, "query"],
    ["FAILED_PRECONDITION", 9, "query"],
    ["INTERNAL", 13, "query"],
    ["UNAVAILABLE", 14, "connection"],
    ["UNAUTHENTICATED", 16, "authentication"],
  ])("does not follow %s, which is raised", async (_name, code, kind) => {
    const { scan, reads } = await session({ get: () => new Status(code), once: once(...updates) });
    expect(refusalOf(await rejection(scan("top/"))).kind).toBe(kind);
    expect(reads()).toEqual(["Get"]);
  });

  test("empty as well, answers once that the level may be hidden", async () => {
    const { scan } = await session({ get: () => [] });
    const page = await scan("top/");
    expect(page).toMatchObject({ keys: [], prefixes: [], cursor: "0", readOutcome: { scope: "unknown" } });
    expect(page.readOutcome?.endReason.split(HIDDEN)).toHaveLength(2);
  });

  test("cut at the bound, answers what it read and that names are missing", async () => {
    function* flood(): Generator<OnceMessage> {
      const update = Array.from({ length: 1_001 }, (_, i) => leaf(elems("top", `leaf${i}`), ""));
      for (let sent = 0; sent <= MAX_UPDATES; sent += update.length) yield { update: { update } };
      yield SYNC;
    }
    const { scan } = await session({ once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : flood()) });
    const page = await scan("top/", { count: 10 });
    expect(page.keys).toHaveLength(10);
    expect(page.readOutcome).toMatchObject({ scope: "incomplete" });
    expect(page.readOutcome?.endReason).toContain("more than 50,000 updates");
  });

  test("broken off without its completion mark, says that names may be missing", async () => {
    const { scan } = await session({
      once: ({ request }) =>
        request.subscribe.updates_only ? [SYNC] : [{ update: notification(updates[1] as Update) }],
    });
    expect((await scan("top/")).readOutcome).toMatchObject({ scope: "incomplete" });
  });
});

describe("what a level holds back", () => {
  const secret = { path: elems("top"), val: jsonIetf({ a: 1, "m:password": "x", "shared-secret": { value: "y" } }) };

  test("a withheld member of a JSON value is listed by its name, with no value", async () => {
    const { scan } = await session({ once: once(secret) });
    const page = await scan("top/");
    expect(page).toMatchObject({ keys: ["top/a", "top/m:password", "top/shared-secret"], prefixes: [] });
    const { scan: alone } = await session({ once: once({ path: elems("top"), val: jsonIetf({ password: "x" }) }) });
    const only = await alone("top/");
    expect(only.keys).toEqual(["top/password"]);
    expect(only.readOutcome).toBeUndefined();
  });

  const entry = (password: string): Update[] => [
    leaf(elems("top", ["user", { password }], "name")),
    leaf(elems("top", ["user", { password }], "role")),
  ];

  test("an entry whose key is a secret is counted once, on the first page alone, and Get is enough", async () => {
    const update = [leaf(elems("top", "a")), leaf(elems("top", "b")), ...entry("leak-1"), ...entry("leak-2")];
    const { scan, reads } = await session({ get: () => [notification(...update)] });
    const first = await scan("top/", { count: 1 });
    expect(first.skipped).toEqual({ count: 2, reason: expect.stringContaining("its key is key material") });
    expect(JSON.stringify(first)).not.toContain("leak");
    const second = await scan("top/", { count: 1, cursor: first.cursor });
    expect(second.keys).toEqual(["top/b"]);
    expect(second.skipped).toBeUndefined();
    expect(reads()).toEqual(["Get", "Get"]);
  });

  test("a level of such entries alone says so and not that nothing was answered, and the level above names it", async () => {
    const { scan, reads } = await session({ get: () => [notification(...entry("leak"))] });
    const page = await scan("top/");
    expect(page).toMatchObject({ keys: [], prefixes: [], skipped: { count: 1 }, readOutcome: { scope: "unknown" } });
    expect(page.readOutcome?.endReason).not.toContain(HIDDEN);
    expect(reads()).toEqual(["Get"]);
    expect(await scan("")).toMatchObject({ prefixes: ["top/"] });
  });
});
