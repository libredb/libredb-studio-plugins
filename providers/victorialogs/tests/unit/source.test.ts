/** The source of a value: its streams and the fields of its lines. */
import { expect, test } from "bun:test";
import { readSource } from "../../src/source";
import { listed, refused, scripted } from "../helpers/scripted";

const PATH = ["app", "a"];
const STREAMS = listed(['{app="a",env="b"}', 2], ['{app="a",env="a"}', 5]);
const FIELDS = listed(["ms", 3], ["_time", 7]);
const parsed = (part: object | undefined) => JSON.parse((part as { text: string }).text) as unknown;

test("both parts are what the server counted as JSON, in one order", async () => {
  const { send, requests } = scripted({ streams: STREAMS, lineFields: FIELDS });
  const { path, kind, parts } = await readSource(send, PATH);
  expect([path, kind]).toEqual([PATH, "value"]);
  expect(parts.map(({ id, label }) => [id, label])).toEqual([
    ["streams", "Streams"],
    ["fields", "Fields"],
  ]);
  expect(parts[0]).toMatchObject({ language: "json", form: "partial", origin: "rendered" });
  expect(parsed(parts[0])).toEqual({
    streams: 2,
    first: [
      { stream: '{app="a",env="a"}', lines: 5 },
      { stream: '{app="a",env="b"}', lines: 2 },
    ],
  });
  expect(parsed(parts[1])).toEqual([
    { field: "_time", lines: 7 },
    { field: "ms", lines: 3 },
  ]);
  expect(requests.map(({ route, params }) => [route, params?.query, params?.limit])).toEqual([
    ["streams", '{app="a"}', "201"],
    ["lineFields", '{app="a"}', undefined],
  ]);
});

test("of more than 200 streams that many are shown, without their lines, which the server does not count then", async () => {
  const many = (count: number) => listed(...Array.from({ length: count }, (_, at) => [`{pod="${at}"}`, 0] as const));
  const sourceOf = async (count: number) =>
    parsed((await readSource(scripted({ streams: many(count), lineFields: listed() }).send, PATH)).parts[0]);
  const cut = (await sourceOf(201)) as { streams: string; first: object[] };
  expect([cut.streams, cut.first.length, cut.first[0]]).toEqual(["more than 200", 200, { stream: '{pod="0"}' }]);
  expect(await sourceOf(200)).toMatchObject({ streams: 200 });
});

test("a part the server refuses says why, and the other is shown", async () => {
  const { parts } = await readSource(scripted({ streams: STREAMS, lineFields: refused(403, "lineFields") }).send, PATH);
  expect(parts[1]).toEqual({
    id: "fields",
    label: "Fields",
    unavailable: "This sign-in may not list the fields of lines.",
  });
  expect(parts[0]).toHaveProperty("text");
  await expect(
    readSource(scripted({ streams: refused(500, "streams"), lineFields: listed() }).send, PATH),
  ).rejects.toMatchObject({ kind: "database" });
});
