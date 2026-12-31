/** The source of a value: its streams and what the server detected in its lines. */
import { expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { refused, scripted } from "../helpers/scripted";

const PATH = ["app", "a"];
const STREAMS = [
  { env: "b", app: "a" },
  { app: "a", env: "a" },
];
const FIELDS = [{ label: "ms", type: "int", cardinality: 7, parsers: ["json"], jsonPath: ["ms"] }];
const parsed = (part: object | undefined) => JSON.parse((part as { text: string }).text) as unknown;

test("both parts are the server's own words as JSON, in one order", async () => {
  const { send, requests } = scripted({ series: STREAMS, detectedFields: { fields: FIELDS, limit: 1_000 } });
  const { path, kind, parts } = await readSource(send, PATH);
  expect([path, kind]).toEqual([PATH, "value"]);
  expect(parts.map(({ id, label }) => [id, label])).toEqual([
    ["streams", "Streams"],
    ["fields", "Detected fields"],
  ]);
  expect(parts[0]).toMatchObject({ language: "json", form: "partial", origin: "rendered" });
  expect((parts[0] as { text: string }).text).toBe(
    '{\n  "streams": 2,\n  "first": [\n    {\n      "app": "a",\n      "env": "a"\n    },\n    {\n      "app": "a",\n      "env": "b"\n    }\n  ]\n}',
  );
  expect(parsed(parts[1])).toEqual([{ label: "ms", type: "int", cardinality: 7, parsers: ["json"] }]);
  expect(requests.map(({ route, params }) => [route, params?.query ?? params?.["match[]"]])).toEqual([
    ["series", '{app="a"}'],
    ["detectedFields", '{app="a"}'],
  ]);
});

test("the first 200 streams are shown of any number", async () => {
  const series = Array.from({ length: 30_000 }, (_, at) => ({ app: "a", pod: String(at) }));
  const { parts } = await readSource(scripted({ series, detectedFields: {} }).send, PATH);
  const { streams, first } = parsed(parts[0]) as { streams: number; first: unknown[] };
  expect([streams, first.length]).toEqual([30_000, 200]);
  expect(parsed(parts[1])).toEqual([]);
});

test("a part the server refuses says why, and the other is shown", async () => {
  const { parts } = await readSource(
    scripted({ series: STREAMS, detectedFields: refused(403, "detectedFields") }).send,
    PATH,
  );
  expect(parts[1]).toEqual({
    id: "fields",
    label: "Detected fields",
    unavailable: "This sign-in may not read the fields of lines.",
  });
  expect(parts[0]).toHaveProperty("text");
  await expect(
    readSource(scripted({ series: refused(500, "series"), detectedFields: {} }).send, PATH),
  ).rejects.toMatchObject({ kind: "database" });
});
