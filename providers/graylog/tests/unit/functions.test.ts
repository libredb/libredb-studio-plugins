/** The queries Studio writes for a stream of the tree: that they read what was clicked and nothing else. */
import { expect, test } from "bun:test";
import { GRAYLOG_FUNCTIONS, graylogSelect, graylogTable, isStreamId } from "../../src/functions";
import { readRequest } from "../../src/request";

const ID = "6b371bce449fd658c3ae41f6";

test("both read the last day of the stream, and Generate Query shows where a limit goes", () => {
  expect(graylogTable([ID])).toBe(`# since=24h streams=${ID}\n*`);
  expect(graylogSelect([ID])).toBe(`# since=24h limit=500 streams=${ID}\n*`);
  expect(Object.keys(GRAYLOG_FUNCTIONS.graylog)).toEqual(["graylogTable", "graylogSelect"]);
  for (const text of [graylogTable([ID]), graylogSelect([ID])]) {
    expect(readRequest(text, 10 ** 12)).toMatchObject({
      form: "messages",
      query: "*",
      streams: [ID],
      rangeStated: true,
    });
  }
});

test("a path that is no stream is refused", () => {
  for (const path of [[], ["Shop"], [ID, "a"], [`${ID} limit=1`], [`${ID}\n`], [ID.toUpperCase()]]) {
    expect(() => graylogTable(path)).toThrow("Nothing was sent.");
    expect(() => graylogSelect(path)).toThrow("Nothing was sent.");
  }
  expect([isStreamId(ID), isStreamId(5), isStreamId(undefined)]).toEqual([true, false, false]);
});
