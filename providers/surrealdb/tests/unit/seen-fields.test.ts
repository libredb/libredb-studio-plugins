/** The fields the first records have: from both versions' answers, and where no record is read. */
import { afterEach, describe, expect, test } from "bun:test";
import { type As, browsed } from "../helpers/browsed";
import { VERSIONS } from "../helpers/captures";
import {
  begin,
  end,
  failed,
  int,
  list,
  record,
  rows,
  Status,
  type Step,
  stopServers,
  text,
  whole,
} from "../helpers/fake-server";
import { callContext, impl, serve } from "../helpers/served";

afterEach(stopServers);

const seen = (columns: readonly { readonly name: string; readonly type: string; readonly provenance?: string }[]) =>
  columns.filter(({ provenance }) => provenance === "sampled").map(({ name, type }) => `${name}: ${type}`);

describe.each(VERSIONS)("the tables of %s", (version) => {
  const describeAs = async (name: string, as: As = "root", kind = "table") => {
    const { tree, server } = await browsed(version, as);
    const { detail } = await tree({ action: "describe", path: ["shop", "live", name], kind });
    return { fields: seen(detail.columns), read: server.received.some(({ text: sent }) => sent.startsWith("SELECT")) };
  };

  test("a table without a schema has the fields its records have beside the defined ones", async () => {
    expect(await describeAs("loose")).toEqual({ fields: ["y: string", "z: object"], read: true });
    expect(await describeAs("nothing")).toEqual({ fields: [], read: true });
  });

  test("a view has the fields its records have", async () => {
    expect(await describeAs("adult", "root", "view")).toEqual({ fields: ["age: int", "name: string"], read: true });
  });

  test("a table with a schema is not read", async () => {
    expect(await describeAs("person")).toEqual({ fields: [], read: false });
  });

  test("a table whose field calls a defined function is not read", async () => {
    for (const as of ["root", "database viewer"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one user after the other.
      expect(await describeAs("calls", as)).toEqual({ fields: [], read: false });
    }
  });

  test("a table whose permission calls one is read by a root user alone", async () => {
    expect(await describeAs("asks")).toEqual({ fields: ["n: int"], read: true });
    expect(await describeAs("asks", "root viewer")).toEqual({ fields: ["n: int"], read: true });
    expect(await describeAs("asks", "namespace editor")).toEqual({ fields: [], read: false });
    expect(await describeAs("asks", "database viewer")).toEqual({ fields: [], read: false });
  });
});

describe("the records of an open table", () => {
  const fieldsOf = async (steps: readonly Step[], info = record({})) => {
    const { session } = await serve(({ text: asked }) =>
      asked.startsWith("SELECT") ? steps : whole(record({ name: text("a") }), info),
    );
    const request = { action: "describe", path: ["t", "t", "a"], kind: "table" } as const;
    const { detail } = (await impl.objects!.tree!(session, request, callContext())) as unknown as {
      detail: { columns: [] };
    };
    return seen(detail.columns);
  };

  test("give each kind of value a member had", async () => {
    const values = [record({ a: int(1), id: text("x") }), int(3), record({ a: text("x"), b: list() })];
    expect(await fieldsOf(whole(values))).toEqual(["a: int | string", "b: array"]);
  });

  test("give what came by the time an answer broke off, or nothing where it is refused", async () => {
    expect(await fieldsOf([begin(1), failed(0, "x"), end(1)])).toEqual([]);
    expect(await fieldsOf([new Status(14, "Connection dropped")])).toEqual([]);
  });

  test("past 4 MiB are not read on", async () => {
    const large = (part: number) =>
      rows(0, [record({ [`m${part}`]: text("x".repeat(1_000_000)) })], { part, last: false });
    const fields = await fieldsOf([begin(1), ...Array.from({ length: 10 }, (_, part) => large(part)), "hold"]);
    expect(fields.length).toBeGreaterThanOrEqual(1);
    expect(fields.length).toBeLessThan(6);
  });

  test("have at most 1,000 names", async () => {
    const wide = record(Object.fromEntries(Array.from({ length: 1_200 }, (_, at) => [`m${at}`, int(at)])));
    expect(await fieldsOf(whole([wide]))).toHaveLength(1_000);
  });

  test("a permission of a field is asked of a user below the root level", async () => {
    const field = record({ name: text("b"), permissions: record({ select: text("fn::may(b)") }) });
    expect(await fieldsOf(whole([record({ a: int(1) })]), record({ fields: list(field) }))).toEqual(["a: int"]);
  });
});
