/** The closed table of requests: each row word for word, and the one address of messages in the one form that peeks. */
import { describe, expect, test } from "bun:test";
import { AZURE_REQUESTS, type AzureRequest, targetOf } from "../../src/requests";
import { refusedBeforeSend } from "../../src/errors";

const line = (request: AzureRequest, base = ""): string => {
  const { method, path, query } = targetOf(request, base);
  return `${method} ${path}${query === "" ? "" : `?${query}`}`;
};

describe("each row", () => {
  test.each<[AzureRequest, string]>([
    [{ row: "containers", count: 5_000 }, "GET /?comp=list&maxresults=5000"],
    [
      { row: "containers", count: 2, prefix: "re", marker: "/acc/x" },
      "GET /?comp=list&maxresults=2&prefix=re&marker=%2Facc%2Fx",
    ],
    [{ row: "container", container: "$root" }, "HEAD /%24root?restype=container"],
    [{ row: "blobs", container: "reports", count: 10 }, "GET /reports?restype=container&comp=list&maxresults=10"],
    [
      {
        row: "blobs",
        container: "reports",
        prefix: "a b/+%",
        delimiter: "/",
        marker: "1!8!U21pdGg-",
        count: 1,
        include: ["snapshots", "metadata"],
      },
      "GET /reports?restype=container&comp=list&prefix=a%20b%2F%2B%25&delimiter=%2F&marker=1%218%21U21pdGg-&maxresults=1&include=snapshots%2Cmetadata",
    ],
    [{ row: "blob", container: "reports", blob: "a b/ü'(1).txt" }, "HEAD /reports/a%20b/%C3%BC%27%281%29.txt"],
    [{ row: "blob", container: "reports", blob: "//x/" }, "HEAD /reports///x/"],
    [{ row: "bytes", container: "reports", blob: "a?b#c", from: 0, to: 9, etag: "0x8" }, "GET /reports/a%3Fb%23c"],
    [{ row: "accountInformation" }, "GET /?restype=account&comp=properties"],
    [{ row: "tables", count: 3 }, "GET /Tables?%24top=3"],
    [{ row: "tables", count: 3, next: "1!4!b2" }, "GET /Tables?%24top=3&NextTableName=1%214%21b2"],
    [{ row: "entities", table: "orders", count: 501 }, "GET /orders()?%24top=501"],
    [
      {
        row: "entities",
        table: "orders",
        filter: "PartitionKey eq 'it''s' and n gt 7L",
        select: ["RowKey", "größe"],
        count: 7,
        next: { partition: "1!4!+/=", row: "1!8!x" },
      },
      "GET /orders()?%24filter=PartitionKey%20eq%20%27it%27%27s%27%20and%20n%20gt%207L&%24select=RowKey%2Cgr%C3%B6%C3%9Fe&%24top=7&NextPartitionKey=1%214%21%2B%2F%3D&NextRowKey=1%218%21x",
    ],
    [
      { row: "entities", table: "orders", count: 7, next: { partition: "p", row: undefined } },
      "GET /orders()?%24top=7&NextPartitionKey=p",
    ],
    [{ row: "queues", count: 1, marker: "/acc/q" }, "GET /?comp=list&maxresults=1&marker=%2Facc%2Fq"],
    [{ row: "queue", queue: "jobs" }, "HEAD /jobs?comp=metadata"],
    [{ row: "peek", queue: "jobs", count: 32 }, "GET /jobs/messages?peekonly=true&numofmessages=32"],
  ])("%j", (request, expected) => {
    expect(line(request)).toBe(expected);
    expect(line(request, "/devstoreaccount1")).toBe(expected.replace(" /", " /devstoreaccount1/"));
  });

  test("reads a range of one state of a blob", () => {
    const request: AzureRequest = { row: "bytes", container: "c-1", blob: "a", from: 5, to: 9, etag: "0x8DC" };
    expect(targetOf(request, "").headers).toEqual({ "x-ms-range": "bytes=5-9", "if-match": '"0x8DC"' });
    expect(targetOf({ row: "blob", container: "c-1", blob: "a" }, "").headers).toEqual({});
  });

  test("states a method that reads, and the names of the parameters it may have", () => {
    for (const [name, row] of Object.entries(AZURE_REQUESTS)) {
      expect([name, ["GET", "HEAD"].includes(row.method)]).toEqual([name, true]);
      expect(row.does).not.toBe("");
    }
  });
});

describe("a name that cannot stand in an address", () => {
  const CONTAINER = "A container is named with at most 63 lower-case letters, digits and hyphens.";
  const QUEUE = CONTAINER.replace("container", "queue");
  const TABLE = "A table is named with 3 to 63 letters and digits.";
  const BLOB = "A blob is named with 1 to 1,024 characters.";
  const DOTS = "A name with a . or .. between slashes cannot stand in an address.";
  const HALF = "A text holds half of a character, which cannot be sent.";
  test.each<[AzureRequest, string]>([
    [{ row: "container", container: "a/b" }, CONTAINER],
    [{ row: "container", container: "" }, CONTAINER],
    [{ row: "blobs", container: "A", count: 1 }, CONTAINER],
    [{ row: "queue", queue: "jobs?x=1" }, QUEUE],
    [{ row: "entities", table: "or", count: 1 }, TABLE],
    [{ row: "entities", table: "orders()", count: 1 }, TABLE],
    [{ row: "blob", container: "abc", blob: "" }, BLOB],
    [{ row: "blob", container: "abc", blob: "x".repeat(1_025) }, BLOB],
    [{ row: "blob", container: "abc", blob: "a/../b" }, DOTS],
    [{ row: "blob", container: "abc", blob: "./b" }, DOTS],
    [{ row: "blob", container: "abc", blob: "b/." }, DOTS],
    [{ row: "blob", container: "abc", blob: "\ud800" }, HALF],
    [{ row: "blobs", container: "abc", prefix: "\udc00", count: 1 }, HALF],
  ])("%j", (request, sentence) => {
    expect(() => targetOf(request, "")).toThrow(refusedBeforeSend(sentence).message);
  });
});

describe("messages", () => {
  const PEEK = /^\/devstoreaccount1\/[a-z0-9$-]+\/messages\?peekonly=true&numofmessages=(?:[1-9]|[12][0-9]|3[0-2])$/;

  test("are reached by one row, whose query is one text", () => {
    const rows = Object.entries(AZURE_REQUESTS).filter(([, { query }]) => query.includes("numofmessages"));
    expect(rows.map(([name]) => name)).toEqual(["peek"]);
  });

  const HOSTILE = [
    "a/messages",
    "a?x=1&peekonly=false",
    "a%2Fmessages",
    "A",
    "a#",
    "a\n",
    "../messages",
    "a/messages?x=",
  ];
  test.each(HOSTILE)("are not reached by a queue, container, table or blob named %j", (name) => {
    for (const request of [
      { row: "queue", queue: name },
      { row: "peek", queue: name, count: 1 },
      { row: "container", container: name },
      { row: "blobs", container: name, count: 1 },
      { row: "entities", table: name, count: 1 },
    ] as const) {
      expect(() => targetOf(request, "/devstoreaccount1")).toThrow("Nothing was sent.");
    }
  });

  test.each([0, 33, -1, 1.5, Number.NaN, "1&peekonly=false" as never])("come in a number a peek takes: %j", (count) => {
    expect(() => targetOf({ row: "peek", queue: "jobs", count }, "")).toThrow("32 messages");
  });

  test("are asked for in the form of a peek alone", () => {
    for (let count = 1; count <= 32; count += 1) {
      const { path, query } = targetOf({ row: "peek", queue: "jobs", count }, "/devstoreaccount1");
      expect(`${path}?${query}`).toMatch(PEEK);
    }
  });
});
