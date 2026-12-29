/** The source of an object: its definition and those of its parts, as both versions write them. */
import { afterEach, describe, expect, test } from "bun:test";
import { browsed } from "../helpers/browsed";
import { VERSIONS } from "../helpers/captures";
import { begin, end, failed, list, NONE, record, stopServers, text, whole } from "../helpers/fake-server";
import { callContext, impl, refusalOf, rejection, serve } from "../helpers/served";

afterEach(stopServers);

describe.each(VERSIONS)("the sources of %s", (version) => {
  const source = async (name: string, kind: string, database = "live") => {
    const { session } = await browsed(version);
    return impl.objects!.source!(session, { path: ["shop", database, name], kind }, callContext());
  };

  test("a table's are its definition and its fields, indexes and events, a statement each", async () => {
    const { parts } = await source("person", "table");
    expect(parts.map(({ id, label }) => [id, label])).toEqual([
      ["definition", "Definition"],
      ["parts", "Fields, indexes, events"],
    ]);
    const [own, inside] = parts as unknown as readonly [{ text: string }, { text: string }];
    expect(own.text).toStartWith("DEFINE TABLE person TYPE NORMAL SCHEMAFULL COMMENT 'people'");
    expect(own.text).toEndWith(";");
    const lines = inside.text.split("\n");
    expect(lines.filter((line) => line.startsWith("DEFINE FIELD"))).toHaveLength(9);
    expect(lines.filter((line) => line.startsWith("DEFINE INDEX"))).toHaveLength(2);
    expect(lines.at(-1)).toStartWith("DEFINE EVENT changed ON person WHEN");
    expect(parts[0]).toMatchObject({ language: "surrealql", form: "complete", origin: "regenerated" });
  });

  test("a function's is its definition alone", async () => {
    const { parts } = await source("fn::deep::er", "function");
    expect(parts).toMatchObject([
      { id: "definition", text: "DEFINE FUNCTION fn::deep::er() { RETURN 1 } PERMISSIONS FULL;" },
    ]);
  });

  test.each(["a b", "a`b", "a\\b", "a'b", "-- x"])("of a table named %j is found", async (name) => {
    const { parts } = await source(name, "table", name);
    expect(parts[0]).toMatchObject({ text: expect.stringMatching(/^DEFINE TABLE `/) });
  });

  test.each([
    ["gone", "table"],
    ["fn::gone", "function"],
  ])("of %s, which is not there, says so", async (name, kind) => {
    const answer = await source(name, kind).catch((error: unknown) => refusalOf(error).message);
    const told = typeof answer === "string" ? answer : JSON.stringify(answer.parts);
    expect(told).toContain("This object is not there any more.");
  });
});

test("a part the server refuses stands beside the other", async () => {
  const { session } = await serve(() => [
    begin(2),
    ...whole(text("DEFINE TABLE a")).slice(1, 2),
    failed(1, "a fault"),
    end(2),
  ]);
  const { parts } = await impl.objects!.source!(session, { path: ["t", "t", "a"], kind: "table" }, callContext());
  expect(parts).toMatchObject([{ text: "DEFINE TABLE a;" }, { id: "parts", unavailable: "a fault." }]);
});

test("a table without fields, indexes and events is its definition alone", async () => {
  const { session } = await serve(() => whole(text("DEFINE TABLE a"), record({ fields: record({}) })));
  const { parts } = await impl.objects!.source!(session, { path: ["t", "t", "a"], kind: "table" }, callContext());
  expect(parts).toMatchObject([{ id: "definition", text: "DEFINE TABLE a;" }]);
  expect(parts).toHaveLength(1);
});

test("a source larger than what is shown is cut and says so", async () => {
  const long = "x".repeat(3_000_000);
  const { session } = await serve(() => whole(text(long), record({ fields: record({}) })));
  const { parts } = await impl.objects!.source!(session, { path: ["t", "t", "a"], kind: "table" }, callContext());
  expect(parts[0]).toHaveProperty("truncated");
});

test("an answer of another shape is not a definition", async () => {
  const { session } = await serve(() => whole(list()));
  const request = { path: ["t", "t", "fn::a"], kind: "function" };
  expect(refusalOf(await rejection(impl.objects!.source!(session, request, callContext()))).kind).toBe("query");
  const { session: other } = await serve(() => whole(NONE));
  expect(
    refusalOf(await rejection(impl.objects!.source!(other, { ...request, kind: "table" }, callContext()))).kind,
  ).toBe("connection");
});
