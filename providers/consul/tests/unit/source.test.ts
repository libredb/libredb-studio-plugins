/** A key and a node as their sources, and what stands in the place of a part that cannot be read. */
import { describe, expect, test } from "bun:test";
import { callContext, refusalOf } from "../helpers/served";
import { type Fixture, session } from "../helpers/session";

interface Part {
  readonly text: string;
  readonly truncated?: unknown;
}

const opened = async (fixture: Fixture = {}) => {
  const open = await session(fixture);
  const source = async (path: readonly string[], kind: string) =>
    (await open.provider.objects?.source?.(open.handle, { path, kind }, callContext())) as unknown as {
      readonly parts: readonly [Part, Part, Part];
    };
  return { ...open, source };
};

describe("a key", () => {
  test("is its stored text unchanged, and its figures", async () => {
    const { source, server, asked } = await opened({ keys: { "a//b": '{"a": 1.0}', text: "x = 1\n" } });
    const { parts } = await source(["a//b"], "key");
    expect(parts[0]).toMatchObject({ id: "value", text: '{"a": 1.0}', language: "json", origin: "stored" });
    expect(JSON.parse(parts[1].text)).toEqual({
      key: "a//b",
      flags: 0,
      createIndex: server.store.get("a//b")?.create,
      modifyIndex: server.store.get("a//b")?.modify,
      lockIndex: 0,
      session: null,
    });
    expect(asked()).toHaveLength(1);
    expect((await source(["text"], "key")).parts[0]).toMatchObject({ text: "x = 1\n", language: "text" });
  });

  test("without a text is told as what it is", async () => {
    const { source } = await opened({ keys: { none: "", bytes: Buffer.from([0xff, 0]), blank: " \n" } });
    expect((await source(["none"], "key")).parts[0]).toMatchObject({ unavailable: "This key has an empty value." });
    expect(JSON.parse((await source(["bytes"], "key")).parts[0].text)).toEqual({
      bytes: 2,
      encoding: "base64",
      value: "/wA=",
    });
    expect(JSON.parse((await source(["blank"], "key")).parts[0].text)).toMatchObject({
      encoding: "utf8",
      value: " \n",
    });
  });

  test("of more than a source may hold is cut, and says so", async () => {
    const { source } = await opened({ keys: { large: "x".repeat(1_100_000) } });
    const { parts } = await source(["large"], "key");
    expect(parts[0].text.length).toBeLessThan(1_100_000);
    expect(parts[0].truncated).toBeDefined();
  });

  test("that is gone, or may not be read, is refused", async () => {
    const { source, server, asked } = await opened({ keys: { a: "1" } });
    expect(await refusalOf(source(["none"], "key"))).toEqual({
      kind: "query",
      message: "The key none does not exist.",
    });
    server.hidden.add("a");
    expect((await refusalOf(source(["a"], "key"))).kind).toBe("permission");
    asked();
    expect((await refusalOf(source(["a", "b"], "key"))).kind).toBe("refused-before-send");
    expect((await refusalOf(source(["x".repeat(4_097)], "key"))).kind).toBe("refused-before-send");
    expect(asked()).toEqual([]);
  });
});

describe("a node", () => {
  const refusing = (part: string): Fixture => ({
    take: ({ path }) => (path.includes(part) ? { status: 403, body: "Permission denied" } : undefined),
  });

  test("is its facts, its services and its checks, without the settings of a proxy", async () => {
    const { source, asked } = await opened();
    const { parts } = await source(["n1"], "node");
    const [node, services, checks] = parts.map(({ text }) => JSON.parse(text));
    expect(node).toMatchObject({ node: "n1", address: "10.1.1.1", meta: { rack: "7" } });
    expect(services).toEqual([
      expect.objectContaining({ id: "web1", service: "web", port: 80, weights: { Passing: 3, Warning: 1 } }),
    ]);
    expect(checks).toHaveLength(2);
    expect(JSON.stringify(parts)).not.toContain("a-secret-setting");
    expect(asked()).toHaveLength(2);
  });

  test("shows what it can where one part is refused, and the refusal where both are", async () => {
    const services = await (await opened(refusing("node-services"))).source(["n1"], "node");
    expect(services.parts.map((part) => "unavailable" in part)).toEqual([true, true, false]);
    const checks = await (await opened(refusing("health/node"))).source(["n1"], "node");
    expect(checks.parts.map((part) => "unavailable" in part)).toEqual([false, false, true]);
    expect((await refusalOf((await opened(refusing("/v1/"))).source(["n1"], "node"))).kind).toBe("permission");
  });

  test("that is not there is refused", async () => {
    const { source } = await opened();
    expect((await refusalOf(source(["none"], "node"))).message).toBe(
      "The node none does not exist, or it may not be read.",
    );
  });
});

test("a service has no source", async () => {
  const { source, asked } = await opened();
  await expect(source(["web"], "service")).rejects.toThrow();
  expect(asked()).toEqual([]);
});
