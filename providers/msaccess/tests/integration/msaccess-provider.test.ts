/** The record from its open to its close over real files, as Studio calls it. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { changed, fixture, PASSWORD } from "../helpers/fixtures";
import { descriptors, openedSince, readersLeft, until } from "../helpers/processes";
import { callContext, openContext, page, readAll, refusalOf, served } from "../helpers/served";

type Provider = Awaited<ReturnType<typeof served>>;

let provider: Provider;
let before: ReadonlySet<string> = new Set();
beforeAll(async () => {
  provider = await served();
  before = descriptors();
});
afterAll(() => until(() => openedSince(before).length === 0));
afterEach(() => {
  expect(readersLeft()).toEqual([]);
});

const opened = async <T>(file: string, work: (handle: never) => Promise<T>, password?: string): Promise<T> => {
  const { handle } = await provider.open(openContext(file, password));
  try {
    return await work(handle as never);
  } finally {
    await provider.close(handle, callContext());
  }
};
const read = async (handle: never, statement: string, bound = page(501)) =>
  readAll(await provider.console.execute(handle, { statement, page: bound }, callContext()));
const tree = (handle: never, request: object) => provider.objects!.tree!(handle, request as never, callContext());

describe("an open", () => {
  test("states the version, and warns of links and of a file of Access 97", async () => {
    const stated = async (name: string) => {
      const { handle, serverVersion, cautions } = await provider.open(openContext(fixture(name)));
      await provider.close(handle, callContext());
      return { serverVersion, cautions };
    };
    expect(await stated("orders-2019.accdb")).toEqual({
      serverVersion: "Access 2019 (ACE 17)",
      cautions: [{ id: "linked-tables", values: { tables: 1 } }],
    });
    expect(await stated("access-97.mdb")).toEqual({
      serverVersion: "Access 97 (Jet 3)",
      cautions: [{ id: "access-97-text" }],
    });
    expect((await stated("calculated.accdb")).cautions ?? []).toEqual([]);
  });

  test("is refused for the wrong file or password, without either in the words", async () => {
    const cases = [
      [undefined, undefined, "config", "Studio admitted no file for this connection."],
      [fixture("access-97.mdb"), "typed-word", "authentication", "This file has no password. Clear Database password."],
      [`${fixture("access-97.mdb")}.missing`, undefined, "connection", "There is no file at this path"],
      ...["password.mdb", "password.accdb"].flatMap((name) => [
        [
          fixture(name),
          undefined,
          "authentication",
          "This file has a password. Put it under Database password.",
        ] as const,
        [fixture(name), "typed-word", "authentication", "The database password is not the one of this file."] as const,
      ]),
    ] as const;
    for (const [file, password, kind, words] of cases) {
      const refusal = await refusalOf(provider.open(openContext(file, password)));
      expect(refusal).toMatchObject({ kind, message: expect.stringContaining(words) });
      expect(refusal.message).not.toMatch(/typed-word|typed\.accdb|msaccess-test-/);
    }
  });

  test.each(["password.mdb", "password.accdb"])("with the password of %s reads it", async (name) => {
    const { rows, rowCount } = await opened(fixture(name), (handle) => read(handle, '{"read": "Table1"}'), PASSWORD);
    expect([rows.length, rowCount]).toEqual([3, 3]);
  });
});

test("a page, the next one and a filtered one", async () => {
  await opened(fixture("orders-2003.mdb"), async (handle) => {
    const ids = async (bound: ReturnType<typeof page>, where = "") =>
      (await read(handle, `{"read": "Orders", "columns": ["Id"]${where}}`, bound)).rows.flat();
    expect(await ids(page(3))).toEqual([1, 2, 3]);
    expect(await ids(page(3, 3))).toEqual([4, 5, 6]);
    expect(await ids(page(3, 3), ', "where": {"Amount": {"gte": "50.005"}, "Paid": true}')).toEqual([57, 59, 61]);
    expect((await refusalOf(read(handle, '{"read": "Orders", "where": {"Amount": 0.5}}'))).message).toContain(
      "A Currency, Decimal or Large Number column takes",
    );
  });
});

test("the values are what the host's codec carries, the exact ones as they were written", async () => {
  const { rows } = await opened(fixture("orders-2019.accdb"), (handle) => read(handle, '{"read": "Types"}'));
  expect(rows[1]).toMatchObject({
    7: "922337203685477.5807",
    16: BigInt("9223372036854775807"),
    17: "9999-12-31T23:59:59.9999999",
  });
  expect(rows[1]?.[14]).toEqual(new Uint8Array([0, 1, 255]));
});

describe("the tree", () => {
  const container: string[] = [];

  test("holds the tables with their rows and the links by name", async () => {
    await opened(fixture("orders-2019.accdb"), async (handle) => {
      expect(await tree(handle, { action: "containers" })).toEqual({ containers: [] });
      expect(await tree(handle, { action: "count", container })).toEqual({
        counts: { table: { count: 6 }, linked: { count: 1 } },
      });
      const { objects } = (await tree(handle, { action: "list", container, kind: "table" })) as { objects: object[] };
      expect(objects).toHaveLength(6);
      expect(objects[1]).toEqual({ path: ["Orders"], name: "Orders", kind: "table", rowCount: 600 });
      expect(await tree(handle, { action: "list", container, kind: "linked" })).toEqual({
        objects: [{ path: ["Elsewhere"], name: "Elsewhere", kind: "linked" }],
      });
    });
  });

  test("describes one table and all, with the relationships and without keys it did not read", async () => {
    await opened(fixture("orders-2019.accdb"), async (handle) => {
      const { detail } = (await tree(handle, { action: "describe", path: ["Orders"], kind: "table" })) as unknown as {
        detail: Record<string, object[]>;
      };
      expect(detail.columns?.at(-1)).toMatchObject({
        name: "Total",
        type: "Calculated",
        isPrimary: false,
        projectable: false,
      });
      expect(detail.columns?.[1]).toEqual({ name: "Customer", type: "Long Integer", nullable: true, isPrimary: false });
      expect(detail.indexes as unknown).toEqual({
        unavailable: "The primary key and the indexes of an Access file are not read in this version.",
      });
      expect(detail.foreignKeys).toEqual([
        { columnName: "Customer", referencedTable: "Customers", referencedPath: ["Customers"], referencedColumn: "Id" },
      ]);
      const all = (await tree(handle, { action: "describeMany", container, kind: "table" })) as { details: object[] };
      expect(all).not.toHaveProperty("truncated");
      expect(all.details[1]).toEqual(detail);
      const two = await tree(handle, { action: "describeMany", container, kind: "table", limit: 2 });
      expect(two).toMatchObject({ truncated: { limit: 2, reason: expect.stringContaining("4 tables are left out") } });
      expect(await tree(handle, { action: "describeMany", container, kind: "linked" })).toEqual({ details: [] });
      expect(await tree(handle, { action: "describe", path: ["Elsewhere"], kind: "linked" })).toMatchObject({
        detail: { columns: [] },
      });
    });
  });

  test("shows a table with a damaged definition as that", async () => {
    const file = changed("orders-2019.accdb", "definition", (bytes) => {
      for (let at = 0; at < bytes.length; at += 4096) {
        if (bytes[at] === 2 && bytes.readUInt32LE(at + 16) === 270) bytes.fill(0, at, at + 4096);
      }
      return bytes;
    });
    await opened(file, async (handle) => {
      const { objects } = (await tree(handle, { action: "list", container, kind: "table" })) as { objects: object[] };
      expect(objects[4]).toEqual({ path: ["Changed"], name: "Changed", kind: "table", status: "damaged" });
      const all = await tree(handle, { action: "describeMany", container, kind: "table" });
      expect(all).toMatchObject({
        truncated: { reason: expect.stringContaining("1 of the tables cannot be described") },
      });
      expect((await refusalOf(read(handle, '{"read": "Changed"}'))).message).toStartWith("The file is damaged");
    });
  });

  test("refuses a path of more than a name", async () => {
    await opened(fixture("orders-2019.accdb"), async (handle) => {
      const refusal = await refusalOf(tree(handle, { action: "describe", path: ["a", "b"], kind: "table" }));
      expect(refusal).toMatchObject({ kind: "refused-before-send" });
    });
  });
});

test("the source of a link says what it is, and nothing of where it leads or how it signs in", async () => {
  await opened(fixture("odbc-link.accdb"), async (handle) => {
    const source = (path: string[], kind: string) => provider.objects!.source!(handle, { path, kind }, callContext());
    const document = await source(["Ordrar"], "linked");
    expect(JSON.parse((document.parts[0] as { text: string }).text)).toEqual({
      name: "Ordrar",
      kind: "ODBC",
      table: "dbo.Ordrar",
    });
    const said = [document, await refusalOf(source(["none"], "linked")), await refusalOf(source(["Lokal"], "table"))];
    said.push(
      await refusalOf(read(handle, '{"read": "Ordrar"}')),
      await refusalOf(read(handle, '{"read": "MSysObjects"}')),
    );
    for (const word of ["Dummy", "PWD", "DSN"])
      expect(JSON.stringify(said).toUpperCase()).not.toContain(word.toUpperCase());
  });
});

test("health and the overview give the version, the size and the number of tables", async () => {
  await opened(fixture("orders-2019.accdb"), async (handle) => {
    expect(await provider.health(handle, callContext())).toMatchObject({
      description: "Access 2019 (ACE 17)",
      databaseSize: "736 KB",
    });
    const overview = await provider.monitoring!.panel!(handle, { panel: "overview" } as never, callContext());
    expect(overview).toMatchObject({
      overview: {
        version: "Access 2019 (ACE 17)",
        databaseSizeBytes: 753_664,
        tableCount: 6,
        metrics: [{ label: "Linked tables", value: 1 }],
      },
    });
  });
});
