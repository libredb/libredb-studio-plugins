/** An answer as rows, through one run of the editor: shapes, bounds and what each warning says. */
import { afterEach, describe, expect, test } from "bun:test";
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
import { answered, callContext, impl, openOn, refusalOf, rejection } from "../helpers/served";

afterEach(stopTargets);

async function runner(script: Script, fields: Record<string, unknown> = {}) {
  const target = await startTarget(script);
  const handle = await openOn(target.port, fields);
  const run = (request: object, runId?: string) =>
    impl.console.execute(
      handle,
      { statement: JSON.stringify(request), page: { unlimited: true }, ...(runId === undefined ? {} : { runId }) },
      callContext(),
    );
  return { target, handle, run, rows: async (request: object) => answered(await run(request)) };
}

const getting = (...update: Update[]): Script => ({ get: () => [{ update } as Notification] });
const object = (path: Update["path"], value: unknown): Update => ({ path, val: jsonIetf(value) });

describe("a get", () => {
  test("of list entries is a row each, keys first, members without their prefix", async () => {
    const { rows } = await runner(
      getting(
        object(elems("interfaces", ["interface", { name: "e1" }]), {
          "m:name": "e1",
          "m:mtu": 1500,
          "m:box": { x: [1] },
        }),
        object(elems("interfaces", ["interface", { name: "e2" }]), { "m:name": "e2", "m:up": true, "m:none": [null] }),
      ),
    );
    expect(await rows({ get: "/interfaces/interface[name=*]" })).toEqual({
      columns: ["name", "mtu", "box", "up", "none"],
      rows: [
        { name: "e1", mtu: "1500", box: '{"x":[1]}', up: null, none: null },
        { name: "e2", mtu: null, box: null, up: "true", none: "[null]" },
      ],
      warnings: [],
    });
  });

  test("keeps a member's prefix where the module changes, as the Keys panel does", async () => {
    const { rows } = await runner(getting(object(elems("m:top"), { "m:x": 1, "aug:added": 2, y: 3, "m:y": 4 })));
    const { columns } = await rows({ get: "/m:top" });
    expect(columns).toEqual(["x", "aug:added", "y", "m:y"]);
    const { rows: wrapped } = await runner(getting(object(elems("m:top"), { "aug:list": [{ "aug:x": 1, "m:x": 2 }] })));
    expect((await wrapped({ get: "/m:top" })).columns).toEqual(["x", "m:x"]);
  });

  test("has at most 500 columns, and says how many the rows shown hold", async () => {
    const entries = [0, 1, 2].map((row) =>
      Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`c${row * 200 + index}`, index])),
    );
    const { rows } = await runner(getting(object(elems("a"), { b: entries })));
    const answer = await rows({ get: "/a" });
    expect(answer.columns).toHaveLength(500);
    const third = Object.values(answer.rows[2] as object);
    expect(third.filter((cell) => cell !== null && cell !== undefined)).toHaveLength(100);
    expect(JSON.stringify(answer)).toContain("500 of 700 columns are shown. Name a narrower path.");
  });

  test("keeps the keys of every path where the members before them fill the columns", async () => {
    const wide = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`c${index}`, index]));
    const { rows } = await runner(
      getting(object(elems(["a", { id: "1" }]), wide), object(elems(["b", { name: "2" }]), { c0: "x", z: 1 })),
    );
    const answer = await rows({ get: ["/a", "/b"] });
    expect(answer.columns.slice(0, 4)).toEqual(["path", "id", "name", "c0"]);
    expect(answer.columns).toHaveLength(500);
    expect(answer.rows[1]).toMatchObject({ path: "/b[name=2]", id: null, name: "2", c0: "x" });
    expect(JSON.stringify(answer.warnings)).toContain("500 of 604 columns are shown");
  });

  test("shows a list's key called key, which the path states, and withholds any other", async () => {
    const entry = object(elems("keys", ["key", { key: "7" }]), {
      "m:key": 7,
      state: { key: "7" },
      usm: { key: "leak" },
    });
    const { rows } = await runner(getting(entry));
    const answer = await rows({ get: "/keys" });
    expect(answer.rows).toEqual([{ key: "7", state: '{"key":"7"}', usm: "{}" }]);
    expect(answer.warnings).toEqual([expect.stringContaining("1 value was withheld")]);
  });

  test("of a container that holds one list is that list", async () => {
    const list = { "m:interface": [{ name: "e1", speed: "18446744073709551615" }, { name: "e2" }] };
    const { rows } = await runner(getting(object(elems("interfaces"), list)));
    expect((await rows({ get: "/interfaces" })).rows).toEqual([
      { name: "e1", speed: "18446744073709551615" },
      { name: "e2", speed: null },
    ]);
  });

  test("tells keys two lists share apart, and a member that differs from its key", async () => {
    const path = elems(["m:instance", { name: "vrf" }], ["protocol", { name: "BGP" }], ["peer", { id: "1" }]);
    const { rows } = await runner(getting(object(path, { id: "other", "a:x": 1, "b:x": 2 })));
    expect((await rows({ get: "/a" })).rows).toEqual([
      { "instance.name": "vrf", "protocol.name": "BGP", id: "1", "id (member)": "other", "a:x": "1", "b:x": "2" },
    ]);
  });

  test("of leaves, or of a mix, is a path and a value", async () => {
    const { rows } = await runner(
      getting(
        object(elems("a", "leaf"), "12"),
        object(elems("a", ["b", { k: "x]" }]), { c: 1.5 }),
        object(elems("e"), {}),
      ),
    );
    expect(await rows({ get: "/a" })).toMatchObject({
      columns: ["path", "value"],
      rows: [
        { path: "/a/leaf", value: "12" },
        { path: "/a/b[k=x\\]]", value: '{"c":1.5}' },
        { path: "/e", value: "{}" },
      ],
    });
  });

  test("of several paths names the path of each row", async () => {
    const { rows } = await runner(getting(object(elems("a"), { x: "1" }), object(elems("b"), { y: "2" })));
    expect((await rows({ get: ["/a", "/b"] })).rows).toEqual([
      { path: "/a", x: "1", y: null },
      { path: "/b", x: null, y: "2" },
    ]);
  });

  test("of an empty object alone still has a row", async () => {
    const { rows } = await runner(getting(object(elems("a"), {})));
    expect((await rows({ get: "/a" })).rows).toEqual([{ path: "/a", value: "{}" }]);
  });

  test("sends the request's own origin over the connection's", async () => {
    const { run, target } = await runner({ get: () => [] }, { pathOrigin: "openconfig" });
    await run({ get: "/a" });
    await run({ get: "/a", origin: "rfc7951" });
    await run({ get: "/a", origin: "" });
    expect(target.received.slice(2).map(({ request }) => request.path[0].origin)).toEqual([
      "openconfig",
      "rfc7951",
      "",
    ]);
  });
});

describe("a once", () => {
  test("is a row per node in the order of the paths, with the type and the time", async () => {
    const message = (name: string, val: object): OnceMessage => ({
      update: { timestamp: "9", update: [{ path: elems("a", name), val }] },
    });
    const { rows } = await runner({
      once: () => [message("b", { uint_val: "18446744073709551615" }), message("a", { string_val: "<b>x</b>" }), SYNC],
    });
    expect((await rows({ once: "/a" })).rows).toEqual([
      { path: "/a/a", value: "<b>x</b>", type: "string", timestamp: "9" },
      { path: "/a/b", value: "18446744073709551615", type: "uint", timestamp: "9" },
    ]);
  });

  test("that broke off says rows may be missing", async () => {
    const { rows } = await runner({
      once: ({ request }) =>
        request.subscribe.updates_only ? [SYNC] : [{ update: { update: [object(elems("a"), 1)] } }],
    });
    expect((await rows({ once: "/a" })).warnings).toEqual([
      "The target ended its answer without saying it was complete, so rows may be missing.",
    ]);
  });
});

describe("what a warning says", () => {
  test("an empty answer proves nothing, by get and by once", async () => {
    const { rows } = await runner({ get: () => [] });
    for (const request of [{ get: "/a" }, { once: "/a" }]) {
      const { rows: none, warnings } = await rows(request);
      expect(none).toEqual([]);
      expect(warnings).toEqual([expect.stringContaining("may be hidden from this account")]);
    }
  });

  test("the limit, a cut cell and what was withheld, with no value of it", async () => {
    const entry = (name: string) =>
      object(elems(["user", { name }]), {
        "shared-secret": { value: "leak" },
        password: "leak",
        note: "x".repeat(70_000),
      });
    const { rows } = await runner(getting(entry("a"), entry("b"), entry("c")));
    const answer = await rows({ get: "/user[name=*]", limit: 2 });
    expect(answer.rows).toHaveLength(2);
    expect(answer.rows[0]?.["note"]).toHaveLength(65_536);
    expect(answer.warnings).toEqual([
      '2 of 3 rows are shown. Name a narrower path, or a higher "limit".',
      "2 cells were cut at 65536 characters.",
      "6 values were withheld because of the node's name, such as a password, a shared secret or a private key. " +
        "3 of them are whole containers, dropped with everything in them.",
    ]);
    expect(JSON.stringify(answer)).not.toContain("leak");
  });

  test("marks that hide or turn a name are written out", async () => {
    const { rows } = await runner(
      getting(object(elems(["a", { k: "x\u202ey" }]), 1), object(elems("b"), { "n\u0007": 1 })),
    );
    expect((await rows({ get: "/a" })).rows[0]?.["path"]).toBe("/a[k=x\\u{202e}y]");
  });
});

describe("a run", () => {
  test("is stopped by its id, and only while it runs", async () => {
    const { handle, run } = await runner({
      once: ({ request }) => (request.subscribe.updates_only ? [SYNC] : ["hold"]),
    });
    const stop = () => impl.console.cancel!(handle, { runId: "r1" }, callContext());
    expect(await stop()).toEqual({ cancelled: false });
    const running = rejection(run({ once: "/a" }, "r1"));
    await Bun.sleep(50);
    expect(refusalOf(await rejection(run({ once: "/a" }, "r1"))).message).toContain("still running");
    expect(await stop()).toEqual({ cancelled: true });
    expect(refusalOf(await running)).toMatchObject({ kind: "cancelled" });
    expect(await stop()).toEqual({ cancelled: false });
  });

  test("on a target without Get names once as the word to use", async () => {
    const { run } = await runner({});
    const refused = refusalOf(await rejection(run({ get: "/a/b", depth: 1 })));
    expect(refused.kind).toBe("query");
    expect(refused.message).toContain('Read it with "once" in place of "get"');
    expect(refused.message).toContain("/a/b");
  });

  test("refused by its grammar sends nothing", async () => {
    const { run, target } = await runner({});
    const before = target.received.length;
    expect(refusalOf(await rejection(run({ set: "/a" })))).toMatchObject({
      kind: "refused-before-send",
      outcome: "not-sent",
    });
    expect(target.received).toHaveLength(before);
  });

  test("a target's error text is one line of at most 500 characters", async () => {
    const { run } = await runner({ get: () => new Status(13, `\u001b[31mboom\n${"y".repeat(900)}`) });
    const { message } = refusalOf(await rejection(run({ get: "/a" })));
    expect(message).toContain("INTERNAL");
    expect(message).toContain("\\u{1b}[31mboom yyy");
    expect(message.length).toBeLessThan(700);
    expect(message).not.toContain("\u001b");
  });
});
