/**
 * Studio's own `find`: its grammar, its matching, the walk over the listing it runs, and the notices that say how much
 * of the bucket was read. S3 has no search, so every claim here is about a listing read page by page.
 */
import { describe, expect, test } from "bun:test";
import type { ListObjectsRequest, S3CallOptions, S3Surface } from "../../src/client";
import { type ParsedS3Command, parseS3Command, type S3ConsoleCommand } from "../../src/console/commands";
import { executeS3Command } from "../../src/console/execute";
import { s3RowActionQuery } from "../../src/console/generators";
import { nameMatcher, objectName } from "../../src/console/name-pattern";
import { s3Result } from "../../src/console/results";
import { decodeS3StartingToken, encodeS3StartingToken } from "../../src/console/token";
import type { ListedObject, ObjectListing } from "../../src/shapes";

type FindCommand = Extract<S3ConsoleCommand, { kind: "find" }>;

function parsed(text: string): ParsedS3Command {
  const result = parseS3Command(text, {});
  if (!result.ok) throw new Error(result.refusal.message);
  return result.parsed;
}
const found = (text: string): FindCommand => parsed(text).command as FindCommand;
function refused(text: string, context = {}): string {
  const result = parseS3Command(text, context);
  if (result.ok) throw new Error(`${text} was accepted`);
  return result.refusal.message;
}

const NOW = Date.parse("2026-12-22T12:00:00Z");
const CALL: S3CallOptions = { signal: new AbortController().signal, deadline: NOW + 60_000 };

/** A bucket of `objects` that answers `perPage` keys a page; its token is the next index. */
function server(objects: readonly ListedObject[], perPage = 1_000) {
  const requests: ListObjectsRequest[] = [];
  const surface = {
    client: {
      listObjectsV2: async (request: ListObjectsRequest): Promise<ObjectListing> => {
        requests.push(request);
        const start = request.continuationToken === undefined ? 0 : Number(request.continuationToken);
        const keys = objects.slice(start, start + Math.min(request.maxKeys, perPage));
        const next = start + keys.length;
        return {
          keys,
          prefixes: [],
          undecodable: 0,
          isTruncated: next < objects.length,
          ...(next < objects.length ? { nextToken: String(next) } : {}),
        };
      },
    },
    fail: (error: unknown) => error,
  } as unknown as S3Surface;
  return { surface, requests };
}

/** The same bucket, each page with two names Studio cannot list beside its keys. */
function undecodable(objects: readonly ListedObject[], perPage: number) {
  const { surface } = server(objects, perPage);
  const listing = surface.client.listObjectsV2.bind(surface.client);
  (surface.client as { listObjectsV2: unknown }).listObjectsV2 = async (request: ListObjectsRequest) => ({
    ...(await listing(request, CALL)),
    undecodable: 2,
  });
  return surface;
}

const keys = (n: number, name: (index: number) => string): ListedObject[] =>
  Array.from({ length: n }, (_, index) => ({ key: name(index), size: 1, lastModified: "2026-12-01T00:00:00Z" }));

/** One run over a bucket whose every page takes `pageMs` of the run's 60 s. */
async function run(text: string, objects: readonly ListedObject[], perPage?: number, pageMs = 0) {
  const { surface, requests } = server(objects, perPage);
  const command = parsed(text);
  const now = () => NOW + requests.length * pageMs;
  const outcome = await executeS3Command(surface, command, { call: CALL, now });
  const result = s3Result(outcome, command, 1);
  return { requests, rows: result.rows, fields: result.fields, notices: (result.warnings ?? []).map((w) => w.message) };
}

describe("the grammar", () => {
  test("a path and its filters", () => {
    expect(found("find s3://infra/env/ --name '*.tfstate'")).toEqual({
      kind: "find",
      bucket: "infra",
      prefix: "env/",
      name: "*.tfstate",
      maxItems: 500,
      maxItemsGiven: false,
    });
    expect(found("find s3://infra --larger-than 10MiB --max-items 5")).toMatchObject({
      prefix: "",
      largerThan: 10_485_760,
      maxItems: 5,
    });
  });

  test.each([
    ["0", 0],
    ["1500", 1_500],
    ["1KiB", 1_024],
    ["2GiB", 2_147_483_648],
    ["1TiB", 1_099_511_627_776],
  ])("--larger-than %s is %d bytes", (text, bytes) => {
    expect(found(`find s3://b --larger-than ${text}`).largerThan).toBe(bytes);
  });

  test.each([
    ["30m", { ageMs: 1_800_000 }],
    ["24h", { ageMs: 86_400_000 }],
    ["7d", { ageMs: 604_800_000 }],
    ["2026-12-01", { at: Date.parse("2026-12-01T00:00:00Z") }],
    ["2026-12-01T10:30:00Z", { at: Date.parse("2026-12-01T10:30:00Z") }],
  ])("--newer-than %s", (text, newerThan) => {
    expect(found(`find s3://b --newer-than ${text}`).newerThan).toEqual(newerThan);
  });

  test.each(["10MB", "1.5GiB", "-1", "KiB", "9007199254740993", "9000TiB"])("--larger-than=%s is refused", (text) => {
    expect(refused(`find s3://b --larger-than=${text}`)).toBe(
      "--larger-than takes a whole number of bytes, or one with KiB, MiB, GiB or TiB, such as 10MiB.",
    );
  });

  test.each(["7w", "yesterday", "2026-13-01", "2026-02-30", "2026-12-01T10:30:00", "0d", "99999999999d"])(
    "--newer-than %s is refused",
    (text) => {
      expect(refused(`find s3://b --newer-than ${text}`)).toBe(
        "--newer-than takes an age, such as 30m, 24h or 7d, or a UTC date, such as 2026-12-01 or 2026-12-01T10:30:00Z.",
      );
    },
  );

  test("what the command cannot do without, and what it does not take", () => {
    expect(refused("find")).toBe("find needs a bucket: write find s3://bucket/prefix --name '*.csv'.");
    expect(refused("find s3:// --name a")).toBe("find needs a bucket: write find s3://bucket/prefix --name '*.csv'.");
    expect(refused("find s3://a s3://b --name a")).toBe(
      "find takes one path: write find s3://bucket/prefix, in single quotes if it holds a space.",
    );
    expect(refused("find s3://a")).toBe(
      "find needs something to look for: write --name, --larger-than or --newer-than. To list every key, run aws s3 ls s3://bucket/ --recursive.",
    );
    expect(refused("find s3://a --name ''")).toBe(
      "--name takes a pattern, such as '*.csv': * stands for any text and ? for one character.",
    );
    expect(refused("aws find s3://a --name a")).toBe(
      "find is Studio's own command, not the AWS CLI's: write it without aws.",
    );
    expect(refused("find s3://b --name a", { pinnedBucket: "a" })).toContain("other than this connection's a");
    expect(refused("find 's3://my bucket/' --name a")).toContain("The path's bucket");
    expect(refused("find s3://a --name a --starting-token x")).toBe(
      "--starting-token is not a token Studio or the AWS CLI wrote for find: run the command again without it, and use the token the result's notice gives.",
    );
    expect(refused(`find s3://a --name ${"a".repeat(1_025)}`)).toContain("--name is longer than 1,024 bytes");
  });
});

describe("matching a name", () => {
  test.each([
    ["*.tfstate", "env/staging/terraform.tfstate", true],
    ["*.tfstate", "env/staging/terraform.tfstate.backup", false],
    ["terraform.*", "env/staging/terraform.tfstate", true],
    ["staging", "env/staging/terraform.tfstate", false],
    ["*staging/*.tfstate", "env/staging/terraform.tfstate", true],
    ["env/*/terraform.tfstate", "env/eu/staging/terraform.tfstate", true],
    ["/terraform.tfstate", "env/terraform.tfstate", false],
    ["report-?.csv", "2026/report-1.csv", true],
    ["report-?.csv", "2026/report-10.csv", false],
    ["report-??.csv", "2026/report-\u{1F600}1.csv", true],
    ["LOG", "log", false],
    ["*", "a/b", true],
    ["logs*", "2026/logs/", true],
    ["a[bc].txt", "ab.txt", false],
    ["a[bc].txt", "a[bc].txt", true],
    ["a.c", "abc", false],
    ["", "", true],
    ["**", "", true],
    ["a*b*c", "a-b-c", true],
    ["a*b*c", "a-c-b", false],
    ["*ab", "aab", true],
    ["a?", "a", false],
    ["a?", "aa", true],
    ["logs", "2026/logs/", false],
    ["*/logs/", "2026/logs/", true],
  ])("%s against %s", (pattern, key, expected) => {
    expect(nameMatcher(pattern)(key)).toBe(expected);
  });

  test("the name is the last segment, a folder marker's own name for a key that ends in a slash", () => {
    expect(objectName("a/b/c.txt")).toBe("c.txt");
    expect(objectName("c.txt")).toBe("c.txt");
    expect(objectName("a/b/")).toBe("b/");
  });

  test("a pattern longer than one 32-bit word matches at each length around it", () => {
    for (const length of [31, 32, 33, 63, 64, 65]) {
      const matches = nameMatcher(`*${"ab".repeat(length)}?`);
      expect(matches(`xx${"ab".repeat(length)}y`)).toBe(true);
      expect(matches(`xx${"ab".repeat(length - 1)}acy`)).toBe(false);
      expect(matches("ab".repeat(length))).toBe(false);
      const exact = nameMatcher("a".repeat(length));
      expect(exact("a".repeat(length))).toBe(true);
      expect(exact("a".repeat(length - 1))).toBe(false);
      expect(exact("a".repeat(length + 1))).toBe(false);
    }
  });

  // The two shapes that make a backtracking matcher slow: many stars, and one star before a long run that almost
  // matches everywhere. A page holds 1,000 keys of at most 1,024 bytes. It is held to a pattern of the same length that
  // every matcher reads in one pass, since a time alone says as much of the machine as of the matcher.
  test.each([
    ["many stars", `${"*a".repeat(500)}b`],
    ["one star before a long run", `*${"a".repeat(511)}b`],
  ])("a page of the longest keys takes about as long as for a plain pattern: %s", (_, pattern) => {
    const key = "a".repeat(1_024);
    const page = (name: string, isMatch: boolean): number => {
      const matches = nameMatcher(name);
      let least = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        let matched = 0;
        const started = performance.now();
        for (let index = 0; index < 1_000; index++) if (matches(key)) matched += 1;
        least = Math.min(least, performance.now() - started);
        expect(matched).toBe(isMatch ? 1_000 : 0);
      }
      return least;
    };
    expect(page(pattern, false)).toBeLessThan(10 * page(`${"?".repeat(pattern.length - 1)}*`, true));
  });
});

describe("the walk", () => {
  test("a match on the last page is found, every page asked whole, with no delimiter", async () => {
    const objects = [...keys(2_500, (index) => `logs/${String(index).padStart(5, "0")}.log`)];
    objects.push({
      key: "zz/terraform.tfstate",
      size: 42,
      lastModified: "2026-12-20T10:00:00.000Z",
      storageClass: "STANDARD",
    });
    const { requests, rows, fields, notices } = await run("find s3://infra --name '*.tfstate'", objects);
    expect(fields).toEqual(["name", "key", "size", "last_modified", "storage_class"]);
    expect(rows).toEqual([
      {
        name: "terraform.tfstate",
        key: "zz/terraform.tfstate",
        size: 42,
        last_modified: "2026-12-20 10:00:00",
        storage_class: "STANDARD",
      },
    ]);
    expect(notices).toEqual(["This run read 2,501 keys, every key of the listing: 1 matches."]);
    expect(requests).toHaveLength(3);
    expect(requests.every((request) => request.maxKeys === 1_000 && request.delimiter === undefined)).toBe(true);
  });

  test("nothing found is said with the number of keys read", async () => {
    const { rows, notices } = await run(
      "find s3://infra/logs/ --name nope",
      keys(3, (index) => `logs/${index}`),
    );
    expect(rows).toEqual([]);
    expect(notices).toEqual(["This run read 3 keys, every key of the listing: 0 match."]);
  });

  test("every filter given must hold", async () => {
    const at = (key: string, size: number, lastModified?: string): ListedObject => ({
      key,
      size,
      ...(lastModified === undefined ? {} : { lastModified }),
    });
    const objects = [
      at("a.log", 2_048, "2026-12-22T11:00:00Z"),
      at("b.log", 1_024, "2026-12-22T11:00:00Z"),
      at("c.log", 2_048, "2026-12-20T11:00:00Z"),
      at("d.txt", 2_048, "2026-12-22T11:00:00Z"),
      at("e.log", 2_048),
    ];
    const { rows, notices } = await run("find s3://b --name '*.log' --larger-than 1KiB --newer-than 24h", objects);
    expect(rows.map((row) => row.key)).toEqual(["a.log"]);
    expect(notices).toEqual([
      "This run read 5 keys, every key of the listing: 1 matches.",
      "1 object that passes the other filters has no date Studio can read, so --newer-than leaves it out.",
    ]);
  });

  test("an object as old as --newer-than says is not newer, and a date Studio cannot read is counted as one", async () => {
    const at = (key: string, lastModified: string): ListedObject => ({ key, size: 1, lastModified });
    const objects = [
      at("at", "2026-12-21T12:00:00.000Z"),
      at("newer", "2026-12-21T12:00:00.001Z"),
      at("unread-1", "yesterday"),
      at("unread-2", ""),
    ];
    const { rows, notices } = await run("find s3://b --newer-than 24h", objects);
    expect(rows.map((row) => row.key)).toEqual(["newer"]);
    expect(notices[1]).toBe(
      "2 objects that pass the other filters have no date Studio can read, so --newer-than leaves them out.",
    );
  });

  test("500 matches stop the run inside a page, and the token goes on after the last shown one", async () => {
    const objects = keys(1_700, (index) => `k${String(index).padStart(4, "0")}${index % 2 === 0 ? ".csv" : ".txt"}`);
    const first = await run("find s3://b --name '*.csv'", objects);
    expect(first.rows).toHaveLength(500);
    expect(first.requests).toHaveLength(1);
    const notice = first.notices[0];
    expect(notice).toStartWith(
      "This run read 999 keys and the result holds the first 500 matches, the most a Studio result holds: to go on, run the command again with --starting-token ",
    );
    const token = notice.split("--starting-token ")[1].slice(0, -1);
    expect(decodeS3StartingToken(token)).toEqual({ truncateAmount: 999 });
    const second = await run(`find s3://b --name '*.csv' --starting-token ${token}`, objects);
    expect(second.rows).toHaveLength(350);
    expect(new Set([...first.rows, ...second.rows].map((row) => row.key)).size).toBe(850);
    expect(second.notices).toEqual(["This run read 701 keys, up to the end of the listing: 350 match."]);
  });

  test("a stop inside the second page resumes in that page, and every match is shown once", async () => {
    const objects = keys(3_000, (index) => `k${String(index).padStart(4, "0")}`);
    const shown: unknown[] = [];
    let text = "find s3://b --name '*' --max-items 400";
    for (let turn = 0; turn < 8; turn++) {
      const { rows, notices, requests } = await run(text, objects);
      shown.push(...rows.map((row) => row.key));
      const token = /--starting-token (\S+)\.$/.exec(notices[0])?.[1];
      if (turn === 2) {
        expect(requests.map((request) => request.continuationToken)).toEqual([undefined, "1000"]);
        expect(decodeS3StartingToken(token as string)).toEqual({ continuationToken: "1000", truncateAmount: 200 });
      }
      if (token !== undefined) text = `find s3://b --name '*' --max-items 400 --starting-token ${token}`;
    }
    expect(shown).toEqual(objects.map((object) => object.key));
  });

  test("a resumed page that comes back shorter hands the rest of its skip to the next page", async () => {
    const objects = keys(1_500, (index) => `k${String(index).padStart(4, "0")}`);
    const first = await run("find s3://b --name '*' --max-items 450", objects);
    const token = first.notices[0].split("--starting-token ")[1].slice(0, -1);
    const second = await run(`find s3://b --name '*' --max-items 450 --starting-token ${token}`, objects, 300);
    expect(second.rows[0].key).toBe("k0450");
    expect(second.rows.at(-1)?.key).toBe("k0899");
    const next = second.notices[0].split("--starting-token ")[1].slice(0, -1);
    expect(decodeS3StartingToken(next)).toEqual({ continuationToken: "900" });
  });

  test("a slow server's walk stops at four fifths of the run's time and hands back where to go on", async () => {
    const { requests, notices } = await run("find s3://b --name nope", keys(60_000, String), 1_000, 5_000);
    expect(requests).toHaveLength(10);
    expect(notices[0]).toStartWith(
      "This run read 10,000 keys, all it had time for, and 0 match so far: the listing goes on, so the search is not complete. To go on, run the command again with --starting-token ",
    );
    const token = notices[0].split("--starting-token ")[1].slice(0, -1);
    expect(decodeS3StartingToken(token)).toEqual({ continuationToken: "10000" });
  });

  test("a stop with keys still to skip hands the rest of the skip back, by time and by page count alike", async () => {
    const objects = keys(60_000, String);
    const resumed = `find s3://b --name nope --starting-token ${encodeS3StartingToken({ truncateAmount: 1_000 })}`;
    const left = async (pageMs: number) => {
      const { requests, notices } = await run(resumed, objects, 10, pageMs);
      expect(notices[0]).toStartWith("This run read 0 keys");
      const token = notices[0].split("--starting-token ")[1].slice(0, -1);
      return { pages: requests.length, next: decodeS3StartingToken(token) };
    };
    expect(await left(5_000)).toEqual({ pages: 10, next: { continuationToken: "100", truncateAmount: 900 } });
    expect(await left(0)).toEqual({ pages: 50, next: { continuationToken: "500", truncateAmount: 500 } });
  });

  test("a listing whose last page comes after four fifths of the time was read whole", async () => {
    const { requests, notices } = await run("find s3://b --name nope", keys(2_000, String), 1_000, 25_000);
    expect(requests).toHaveLength(2);
    expect(notices).toEqual(["This run read 2,000 keys, every key of the listing: 0 match."]);
  });

  test("names Studio cannot list are counted over every page read", async () => {
    const surface = undecodable(keys(3, String), 1);
    const command = parsed("find s3://b --name nope");
    const outcome = await executeS3Command(surface, command, { call: CALL, now: () => NOW });
    expect(outcome).toMatchObject({ kind: "found", keysRead: 3, undecodable: 6 });
  });

  test("--max-items words its own stop, and a stop at a page's end hands back the next page's token", async () => {
    const { notices } = await run("find s3://b --name '*' --max-items 2", keys(4, String), 2);
    expect(notices[0]).toStartWith(
      "This run read 2 keys and the result holds the first 2 matches: to go on, run the command again with --starting-token ",
    );
    const token = notices[0].split("--starting-token ")[1].slice(0, -1);
    expect(decodeS3StartingToken(token)).toEqual({ continuationToken: "2" });
  });

  test("the last match of the listing's last page leaves no token", async () => {
    const { notices } = await run("find s3://b --name '*' --max-items 2", keys(2, String));
    expect(notices).toEqual(["This run read 2 keys, every key of the listing: 2 match."]);
  });

  test("the walk stops at its page limit and says that the search is not complete", async () => {
    const { requests, rows, notices } = await run("find s3://b --name nope", keys(60_000, String));
    expect(rows).toEqual([]);
    expect(requests).toHaveLength(50);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toStartWith(
      "This run read 50,000 keys, in 50 requests, the most one run sends, and 0 match so far: the listing goes on, so the search is not complete. To go on, run the command again with --starting-token ",
    );
  });

  test("a cancelled run sends no further page", async () => {
    const controller = new AbortController();
    const { surface, requests } = server(keys(5_000, String));
    const listing = surface.client.listObjectsV2.bind(surface.client);
    (surface.client as { listObjectsV2: unknown }).listObjectsV2 = async (request: ListObjectsRequest) => {
      const page = await listing(request, CALL);
      controller.abort(new Error("cancelled"));
      return page;
    };
    const command = parsed("find s3://b --name nope");
    const call = { ...CALL, signal: controller.signal };
    await expect(executeS3Command(surface, command, { call, now: () => NOW })).rejects.toThrow("cancelled");
    expect(requests).toHaveLength(1);
  });
});

describe("ls --summarize counts past the last shown row", () => {
  const LS = "aws s3 ls s3://ml-artifacts --recursive --summarize";

  test("2,500 objects sum to 2,500, with 500 rows shown and the token after the last shown row", async () => {
    const { requests, rows, notices } = await run(LS, keys(2_500, String));
    expect(rows).toHaveLength(500);
    expect(notices).toHaveLength(2);
    const token = /--starting-token (\S+)\.$/.exec(notices[0])?.[1] ?? "";
    expect(decodeS3StartingToken(token)).toEqual({ continuationToken: "500" });
    expect(notices[1]).toBe("Total Objects: 2500. Total Size: 2500.");
    expect(requests.map((request) => request.maxKeys)).toEqual([500, 1_000, 1_000]);
  });

  test("60,000 objects say that the totals are not complete", async () => {
    const { requests, notices } = await run(LS, keys(60_000, String));
    expect(requests).toHaveLength(50);
    expect(notices[1]).toBe(
      "Total Objects: 49500. Total Size: 49500. These totals are not complete: the listing goes on after 50 requests, the most one run sends.",
    );
  });

  test("each page past the last shown row asks for --page-size keys", async () => {
    const { requests } = await run(`${LS} --page-size 700`, keys(2_500, String));
    expect(requests.map((request) => request.maxKeys)).toEqual([500, 700, 700, 700]);
  });

  test("a slow server's count stops at four fifths of the run's time, keeps the rows and says why", async () => {
    const { requests, rows, notices } = await run(LS, keys(60_000, String), 1_000, 5_000);
    expect(rows).toHaveLength(500);
    expect(requests).toHaveLength(10);
    expect(notices[1]).toBe(
      "Total Objects: 9500. Total Size: 9500. These totals are not complete: the listing goes on after 10 requests, all this run had time for.",
    );
  });

  test("small pages on a slow server end the run in time too, with the rows it read and where they go on", async () => {
    const { requests, rows, notices } = await run(`${LS} --page-size 10`, keys(60_000, String), 1_000, 5_000);
    expect(requests).toHaveLength(10);
    expect(rows).toHaveLength(100);
    expect(notices[0]).toStartWith(
      "The result holds the first 100 rows, all this run had time for: to read on, run aws s3api list-objects-v2 --bucket ml-artifacts --starting-token ",
    );
    const token = /--starting-token (\S+)\.$/.exec(notices[0])?.[1] ?? "";
    expect(decodeS3StartingToken(token)).toEqual({ continuationToken: "100" });
    expect(notices[1]).toBe(
      "Total Objects: 100. Total Size: 100. These totals are not complete: the listing goes on after 10 requests, all this run had time for.",
    );
  });

  test("the totals say that they leave out the names Studio cannot list", async () => {
    const command = parsed(LS);
    const surface = undecodable(keys(1_200, String), 500);
    const outcome = await executeS3Command(surface, command, { call: CALL, now: () => NOW });
    const notices = (s3Result(outcome, command, 1).warnings ?? []).map((warning) => warning.message);
    expect(notices.slice(1)).toEqual([
      "Total Objects: 1200. Total Size: 1200. The names Studio does not list are not counted.",
      "6 names on the pages read are not UTF-8 text or not a valid name, so Studio does not list them.",
    ]);
  });

  test("without --summarize the listing still stops at its last shown row", async () => {
    const { requests } = await run("aws s3 ls s3://ml-artifacts --recursive", keys(2_500, String));
    expect(requests).toHaveLength(1);
  });
});

describe("the Find row action", () => {
  test("a bucket's row opens a find over the whole bucket, which the console accepts", () => {
    const text = s3RowActionQuery(["ml-artifacts"], "find");
    expect(text).toBe("find s3://ml-artifacts/ --name '*'");
    expect(found(text as string)).toMatchObject({ bucket: "ml-artifacts", prefix: "", name: "*" });
  });

  test("a bucket Studio cannot address gets no command", () => {
    expect(s3RowActionQuery(["my bucket"], "find")).toBeNull();
  });

  test("an action the object model does not declare is a defect", () => {
    expect(() => s3RowActionQuery(["b"], "drop")).toThrow('The S3 object model declares no row action "drop"');
  });
});
