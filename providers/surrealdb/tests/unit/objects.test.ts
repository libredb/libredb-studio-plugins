/** The tree over what both versions answered to each kind of user, and over answers no version was seen to give. */
import { afterEach, describe, expect, test } from "bun:test";
import { kindOf } from "../../src/objects";
import type { WireValue } from "../../src/wire-value";
import { type As, browsed } from "../helpers/browsed";
import { VERSIONS } from "../helpers/captures";
import {
  begin,
  end,
  failed,
  list,
  NONE,
  record,
  rows,
  type Step,
  stopServers,
  text,
  whole,
} from "../helpers/fake-server";
import { callContext, impl, refusalOf, rejection, serve } from "../helpers/served";

afterEach(stopServers);

const names = (answer: { readonly containers: readonly { readonly name: string }[] }) =>
  answer.containers.map(({ name }) => name);
const NOT_ALLOWED = { kind: "ERROR_KIND_NOT_ALLOWED" };

describe.each(VERSIONS)("the tree of %s", (version) => {
  test("holds the namespaces and their databases", async () => {
    const { tree } = await browsed(version);
    const root = await tree({ action: "containers" });
    expect(names(root)).toEqual(expect.arrayContaining(["main", "other", "shop"]));
    expect(root.containers.at(-1)).toMatchObject({ level: 0 });
    const inside = await tree({ action: "containers", parent: ["shop"] });
    expect(names(inside)).toEqual(["-- x", "1a", "a b", "a'b", "a.b", "a\\b", "a`b", "empty", "live", "select"]);
    expect(inside.containers[0]).toEqual({ path: ["shop", "-- x"], name: "-- x", level: 1 });
  });

  test("holds a user of a namespace or a database to it, without a request", async () => {
    for (const as of ["namespace editor", "database viewer"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one user after the other.
      const { tree, server } = await browsed(version, as);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(names(await tree({ action: "containers" }))).toEqual(["shop"]);
      expect(server.received).toEqual([]);
    }
    const { tree, server } = await browsed(version, "database viewer");
    expect(names(await tree({ action: "containers", parent: ["shop"] }))).toEqual(["live"]);
    expect(server.received).toEqual([]);
  });

  test.each<As>(["root", "root viewer", "namespace editor", "database viewer"])(
    "counts and lists for the %s",
    async (as) => {
      const { tree } = await browsed(version, as);
      const container = ["shop", "live"];
      const listed = async (kind: string) =>
        (await tree({ action: "list", container, kind })).objects.map(({ name }: { name: string }) => name);
      expect(await tree({ action: "count", container })).toEqual({
        counts: { table: { count: 6 }, relation: { count: 1 }, view: { count: 1 }, function: { count: 3 } },
      });
      expect(await listed("table")).toEqual(["asks", "calls", "hidden", "loose", "nothing", "person"]);
      expect(await listed("relation")).toEqual(["knows"]);
      expect(await listed("view")).toEqual(["adult"]);
      expect(await listed("function")).toEqual(["fn::deep::er", "fn::greet", "fn::twice"]);
    },
  );

  test("describes a table by its definition", async () => {
    const { tree } = await browsed(version);
    const { detail } = await tree({ action: "describe", path: ["shop", "live", "person"], kind: "table" });
    const column = (name: string, type: string, more: object = {}) => ({
      name,
      type,
      nullable: false,
      isPrimary: false,
      ...more,
    });
    expect(detail).toEqual({
      path: ["shop", "live", "person"],
      columns: [
        column("id", "record<person>", { isPrimary: true }),
        column("addr", "object"),
        column("addr.city", "string"),
        column("age", "none | int", { nullable: true, defaultValue: "1" }),
        column("best", "none | record<person>", { nullable: true }),
        column("either", "none | record<person | loose>", { nullable: true }),
        column("name", "string"),
        column("tags", "array<string>"),
        column("up", "any", { nullable: true }),
      ],
      indexes: [
        { name: "by_name", columns: ["name"], unique: true },
        { name: "by_two", columns: ["name", "age"], unique: false },
      ],
      foreignKeys: [
        {
          columnName: "best",
          referencedTable: "person",
          referencedPath: ["shop", "live", "person"],
          referencedColumn: "id",
        },
      ],
    });
  });

  test("describes a relation table with the two tables it joins", async () => {
    const { tree } = await browsed(version);
    const { detail } = await tree({ action: "describe", path: ["shop", "live", "knows"], kind: "relation" });
    expect(detail.columns.map(({ name }: { name: string }) => name)).toEqual(["id", "in", "out", "since"]);
    expect(detail.foreignKeys.map(({ columnName }: { columnName: string }) => columnName)).toEqual(["in", "out"]);
  });

  test("describes a function without columns and without a request", async () => {
    const { tree, server } = await browsed(version);
    const path = ["shop", "live", "fn::greet"];
    expect(await tree({ action: "describe", path, kind: "function" })).toEqual({
      detail: { path, columns: [], indexes: [], foreignKeys: [] },
    });
    expect(server.received).toEqual([]);
  });

  test.each(["a b", "a`b", "a\\b", "a'b", "select", "a.b", "1a", "-- x"])(
    "finds a table, a field and an index named %j",
    async (name) => {
      const { tree } = await browsed(version);
      const { detail } = await tree({ action: "describe", path: ["shop", name, name], kind: "table" });
      expect(detail.columns.map((column: { name: string }) => column.name)).toEqual(["id", name]);
      expect(detail.indexes).toEqual([{ name, columns: [name], unique: false }]);
    },
  );

  test("says that a table is gone", async () => {
    const { tree } = await browsed(version);
    const refusal = refusalOf(
      await rejection(tree({ action: "describe", path: ["shop", "live", "gone"], kind: "table" })),
    );
    expect(refusal).toEqual({ kind: "query", message: "This object is not there any more." });
  });

  test("describes the tables of a kind in one text, without the fields of their records", async () => {
    const { tree, server } = await browsed(version);
    const { details, truncated } = await tree({ action: "describeMany", container: ["shop", "live"], kind: "table" });
    expect(
      details.map(({ path, columns }: { path: string[]; columns: unknown[] }) => [path[2], columns.length]),
    ).toEqual([
      ["asks", 1],
      ["calls", 2],
      ["hidden", 1],
      ["loose", 2],
      ["nothing", 1],
      ["person", 9],
    ]);
    expect(truncated).toBeUndefined();
    expect(server.received).toHaveLength(2);
  });
});

describe("a tree the server does not answer as a whole", () => {
  const tree = async (steps: (asked: string) => readonly Step[], request: object, fields: object = {}) => {
    const { server, session } = await serve(({ text: asked }) => steps(asked), { fields: { ...fields } });
    return { server, answer: impl.objects!.tree!(session, request as never, callContext()) };
  };
  const container = ["t", "t"];

  test("a user who may not list is told so in each count and in a list", async () => {
    const refused = () => [begin(2), failed(0, "x", NOT_ALLOWED), failed(1, "x", NOT_ALLOWED), end(2)];
    const { answer } = await tree(refused, { action: "count", container });
    const unavailable = expect.stringContaining("This user may not list what the database holds.");
    expect(await answer).toEqual({
      counts: { table: { unavailable }, relation: { unavailable }, view: { unavailable }, function: { unavailable } },
    });
    const list = await tree(() => [begin(1), failed(0, "x", NOT_ALLOWED), end(1)], {
      action: "list",
      container,
      kind: "table",
    });
    expect(refusalOf(await rejection(list.answer)).kind).toBe("permission");
  });

  test("a user who may not list the namespaces or databases sees the ones the connection names", async () => {
    const refused = () => [begin(1), failed(0, "x", NOT_ALLOWED), end(1)];
    expect(await (await tree(refused, { action: "containers" })).answer).toMatchObject({
      containers: [{ path: ["t"] }],
    });
    expect(await (await tree(refused, { action: "containers", parent: ["t"] })).answer).toMatchObject({
      containers: [{ path: ["t", "t"] }],
    });
    const other = await tree(refused, { action: "containers", parent: ["other"] });
    expect(refusalOf(await rejection(other.answer)).kind).toBe("permission");
    const unnamed = await tree(refused, { action: "containers" }, { database: undefined, schema: undefined });
    expect(await unnamed.answer).toEqual({
      containers: [],
      needsConfiguration: expect.stringContaining("Name one in Namespace."),
    });
  });

  test("any other failure is the answer's", async () => {
    for (const action of [
      { action: "containers" },
      { action: "containers", parent: ["t"] },
      { action: "count", container },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one request after the other.
      const { answer } = await tree(() => [begin(1), failed(0, "a fault"), end(1)], action);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await rejection(answer)).toBeInstanceOf(Error);
    }
  });

  test("more than 10,000 tables are not listed, and the functions beside them are counted", async () => {
    const entry = list(text("x"), text("NORMAL"), { value: "bool", bool: false } as WireValue);
    const tables = Array.from({ length: 10_001 }, () => entry);
    const { answer } = await tree(() => whole(list(...tables), list(text("a"))), { action: "count", container });
    expect(await answer).toMatchObject({
      counts: { table: { unavailable: expect.stringContaining("10,000 tables") }, function: { count: 1 } },
    });
  });

  test("an entry of another shape is left out", async () => {
    const { answer } = await tree(() => whole(list(text("x"), list(NONE), list(text("a")))), {
      action: "list",
      container,
      kind: "table",
    });
    expect(await answer).toMatchObject({ objects: [{ name: "a" }] });
  });

  test("a name that no header carries is refused before a request", async () => {
    const { answer, server } = await tree(() => whole(NONE), { action: "count", container: ["\u00fc", "t"] });
    expect(refusalOf(await rejection(answer)).message).toContain("printable ASCII");
    expect(server.received).toEqual([]);
  });

  test("a table dropped after it was listed is left out, and where each is refused that is the answer", async () => {
    const listing = list(
      ...["a", "b"].map((name) => list(text(name), text("NORMAL"), { value: "bool", bool: false } as WireValue)),
    );
    const some = (asked: string) =>
      asked.startsWith("INFO") ? [begin(2), failed(0, "gone"), rows(1, [record({})]), end(2)] : whole(listing);
    const one = await tree(some, { action: "describeMany", container, kind: "table" });
    expect(await one.answer).toMatchObject({ details: [{ path: ["t", "t", "b"] }] });
    const none = (asked: string) =>
      asked.startsWith("INFO") ? [begin(2), failed(0, "gone"), failed(1, "gone"), end(2)] : whole(listing);
    const all = await tree(none, { action: "describeMany", container, kind: "table" });
    expect(refusalOf(await rejection(all.answer)).message).toBe("gone.");
  });

  test("300 tables are described 50 in a text, and 200 of them", async () => {
    const listing = list(
      ...Array.from({ length: 300 }, (_, at) =>
        list(text(`n${at}`), text("NORMAL"), { value: "bool", bool: false } as WireValue),
      ),
    );
    const counts: number[] = [];
    const { answer } = await tree(
      (asked) => {
        if (!asked.startsWith("INFO")) return whole(listing);
        const statements = asked.split(";\n").length;
        counts.push(statements);
        return whole(...Array.from({ length: statements }, () => record({})));
      },
      { action: "describeMany", container, kind: "table" },
    );
    const { details, truncated } = (await answer) as unknown as { details: unknown[]; truncated: object };
    expect(details).toHaveLength(200);
    expect(truncated).toEqual({ limit: 200, reason: "Only the first 200 were read." });
    expect(counts).toEqual([50, 50, 50, 50]);
  });

  test("details that pass the bound end with the ones read by then", async () => {
    const listing = list(
      ...Array.from({ length: 120 }, (_, at) =>
        list(text(`n${at}`), text("NORMAL"), { value: "bool", bool: false } as WireValue),
      ),
    );
    const heavy = record({ x: text("x".repeat(300_000)) });
    const { answer } = await tree(
      (asked) => (asked.startsWith("INFO") ? whole(...asked.split(";\n").map(() => heavy)) : whole(listing)),
      { action: "describeMany", container, kind: "table" },
    );
    const { details, truncated } = (await answer) as unknown as { details: unknown[]; truncated: { reason: string } };
    expect(details).toHaveLength(100);
    expect(truncated.reason).toContain("Only 100 were read.");
  });
});

test("a kind the manifest has not is a caller's defect", () => {
  expect(() => kindOf("index")).toThrow(TypeError);
});
