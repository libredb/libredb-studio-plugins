import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "../../src/client";
import { sheet } from "../helpers/cells";
import { bounds, clientOf } from "../helpers/client-of";
import { CLIENT_EMAIL, SPREADSHEET_ID } from "../helpers/credentials";
import { passThroughEgress } from "../helpers/egress";
import { failure } from "../helpers/failure";
import { type FakeGoogle, fakeGoogle, googleError, quotaError, spreadsheetOf } from "../helpers/fake-google-sheets";

let google: FakeGoogle;
let client: Client;

beforeEach(async () => {
  google = await fakeGoogle(spreadsheetOf(sheet(0, "Orders", [["Id"], [1]])));
  client = clientOf(google);
});
afterEach(async () => {
  client.close();
  await google.close();
});

const about = () => client.send({ operation: "about" }, bounds());
const block = (more = {}) =>
  client.send({ operation: "block", ranges: ["'Orders'!A1:B2"], show: "values", merges: false }, bounds(more));

describe("a request", () => {
  test("carries the token in its header and in no address, and one sign-in serves many", async () => {
    await about();
    await block();
    expect(google.assertions).toHaveLength(1);
    expect(google.reads.map(({ authorization }) => authorization)).toEqual(Array(2).fill("Bearer ya29.made-token-1"));
    for (const { url } of google.reads) expect(url).not.toMatch(/ya29|token|gserviceaccount/);
  });

  test("dials through the egress service alone", async () => {
    client.close();
    const egress = passThroughEgress();
    client = clientOf(google, egress);
    await about();
    expect(new Set(egress.asked)).toEqual(new Set(["127.0.0.1"]));
    expect(egress.asked.length).toBeGreaterThanOrEqual(2);
  });

  test("a refusal of the egress service is its own object, and nothing is sent", () => {
    client.close();
    const refusal = new Error("not admitted");
    const egress = {
      ...passThroughEgress(),
      lookup: () => {
        throw refusal;
      },
    };
    let thrown: unknown;
    try {
      clientOf(google, egress);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(refusal);
    expect(google.assertions).toHaveLength(0);
  });

  test("a redirect is not followed", async () => {
    let connections = 0;
    const other = createServer((_, response) => response.end("{}")).on("connection", () => (connections += 1));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const location = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    google.instead = () => ({ status: 302, body: {}, headers: { location } });
    const { kind, message } = await failure(about());
    expect(kind).toBe("connection");
    expect(message).toContain("which is not followed");
    google.insteadOfToken = google.instead as () => undefined;
    client.close();
    client = clientOf(google);
    expect((await failure(about())).message).toContain("which is not followed");
    expect(connections).toBe(0);
    await new Promise((resolve) => other.close(resolve));
  });

  test("a token that was taken back is asked for once more", async () => {
    await about();
    google.revoke();
    await about();
    expect(google.assertions).toHaveLength(2);
    expect(google.reads.map(({ authorization }) => authorization.at(-1))).toEqual(["1", "1", "2"]);
  });

  test("a token that is refused twice is not asked for a third time", async () => {
    google.instead = () => googleError(401, "UNAUTHENTICATED");
    expect(await failure(about())).toMatchObject({
      kind: "authentication",
      message: "Google refused the token right after a new sign-in.",
    });
    expect(google.reads).toHaveLength(2);
    expect(google.assertions).toHaveLength(2);
  });

  test("two requests whose token was taken back share one new sign-in", async () => {
    await about();
    google.revoke();
    await Promise.all([about(), block()]);
    expect(google.assertions).toHaveLength(2);
  });

  test("a stop between the new sign-in and the second request sends no second request", async () => {
    await about();
    google.revoke();
    const stop = new AbortController();
    google.insteadOfToken = () => {
      stop.abort();
      return undefined;
    };
    expect((await failure(client.send({ operation: "about" }, bounds({ signal: stop.signal })))).kind).toBe(
      "cancelled",
    );
    await Bun.sleep(20);
    expect(google.reads).toHaveLength(2);
  });

  test.each([
    ["a used up quota", quotaError(), "query"],
    ["a server that is not available", googleError(503, "UNAVAILABLE"), "connection"],
    ["a lost answer", "lose", "connection"],
    ["a page of HTML", { status: 200, body: "<html>Sign in</html>" }, "connection"],
    ["JSON of another form", { status: 200, body: ["a"] }, "connection"],
    ["the answer of another spreadsheet", { status: 200, body: { spreadsheetId: "another" } }, "connection"],
    ["a compressed answer", { status: 200, body: {}, headers: { "content-encoding": "gzip" } }, "connection"],
  ] as const)("%s is sent once", async (_what, instead, kind) => {
    google.instead = () => instead;
    const refused = await failure(block());
    expect(refused.kind).toBe(kind);
    expect(refused.message).not.toMatch(/4711|Orders|gserviceaccount|127\.0\.0\.1/);
    expect(google.reads).toHaveLength(1);
  });

  test("a refusal longer than one of Google's is not read", async () => {
    const { status, body } = googleError(403, "PERMISSION_DENIED") as { status: number; body: object };
    google.instead = () => ({ status, body: { ...body, more: "x".repeat(1_048_576) } });
    expect((await failure(about())).message).toContain("did not answer as");
    google.instead = () => ({ status, body: { ...body, more: "x".repeat(1_000_000) } });
    expect((await failure(about())).message).toContain("is not shared");
  });

  test("an answer nested deeper than one of Google's is not parsed", async () => {
    google.instead = () => ({ status: 200, body: JSON.parse(`${"[".repeat(40)}${"]".repeat(40)}`) as unknown });
    expect(await failure(block())).toMatchObject({ kind: "byte-budget-refusal", facts: {} });
  });

  test("an answer larger than it may be says that fewer rows may fit", async () => {
    google.instead = () => ({ status: 200, body: { spreadsheetId: "x".repeat(70_000) } });
    const refused = await failure(client.send({ operation: "alive" }, bounds()));
    expect(refused).toMatchObject({ kind: "byte-budget-refusal", facts: { tooLarge: true } });
  });

  test("an address longer than Google takes is not sent", async () => {
    const ranges = Array.from({ length: 400 }, (_, at) => `'Sheet number ${at}'!A1:B2`);
    expect((await failure(client.send({ operation: "heads", ranges }, bounds()))).message).toContain("one address");
    expect(google.reads).toHaveLength(0);
  });

  test("a time that ran out says so", async () => {
    google.instead = () => "hang";
    const refused = await failure(block({ deadline: Date.now() + 300 }));
    expect(refused).toMatchObject({ kind: "timeout" });
    expect((await failure(block({ deadline: Date.now() }))).kind).toBe("timeout");
  });

  test("a check of the connection does not wait behind a block of cells", async () => {
    google.instead = ({ ranges }) => (ranges.length > 0 ? "hang" : undefined);
    const stop = new AbortController();
    const waiting = failure(block({ signal: stop.signal }));
    await client.send({ operation: "alive" }, bounds({ deadline: Date.now() + 5_000 }));
    stop.abort();
    expect((await waiting).kind).toBe("cancelled");
  });

  test("a close ends what is out and what comes after it", async () => {
    google.instead = () => "hang";
    const waiting = failure(block());
    while (google.reads.length === 0) await Bun.sleep(5);
    client.close();
    expect((await waiting).message).toBe("The connection was closed.");
    expect((await failure(about())).message).toBe("The connection was closed.");
  });
});

describe("a sign-in", () => {
  test("is not given out after a close, though its token has time left", async () => {
    await client.signIn(bounds());
    client.close();
    expect((await failure(client.signIn(bounds()))).message).toBe("The connection was closed.");
  });

  test("that was refused names the reason and nothing of the key", async () => {
    google.insteadOfToken = () => ({
      status: 400,
      body: { error: "invalid_grant", error_description: `Invalid JWT Signature for ${CLIENT_EMAIL}` },
    });
    const refused = await failure(client.signIn(bounds()));
    expect(refused).toMatchObject({ kind: "authentication", facts: { code: "invalid_grant" } });
    expect(refused.message).toBe("Google refused the key. It may have been deleted, or its service account.");
    expect(google.reads).toHaveLength(0);
  });

  test("answered by something else than Google is no sign-in", async () => {
    google.insteadOfToken = () => ({ status: 200, body: "<html></html>" });
    expect((await failure(client.signIn(bounds()))).message).toContain("did not answer as");
  });
});

describe("what the client knows of its reads", () => {
  test("counts every one that was sent, refused and repeated ones too", async () => {
    await about();
    google.revoke();
    await about();
    google.instead = () => quotaError();
    await failure(about());
    expect(client.readsOfTheMinute()).toBe(4);
    expect(google.reads).toHaveLength(4);
  });

  test("a read that failed ends what an earlier answer was worth, and a stop does not", async () => {
    expect(client.sinceHeard()).toBeUndefined();
    await about();
    expect(client.sinceHeard()).toBeLessThan(5_000);
    await failure(client.send({ operation: "about" }, bounds({ signal: AbortSignal.abort() })));
    expect(client.sinceHeard()).toBeLessThan(5_000);
    google.shared = false;
    await failure(about());
    expect(client.sinceHeard()).toBeUndefined();
  });

  test("does not grow older or younger with the clock of the machine", async () => {
    await about();
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() - 3_600_000);
    try {
      const since = client.sinceHeard();
      expect(since).toBeGreaterThanOrEqual(0);
      expect(since).toBeLessThan(5_000);
    } finally {
      clock.mockRestore();
    }
  });

  test("an answer names the spreadsheet of the connection", async () => {
    expect((await about()).spreadsheetId).toBe(SPREADSHEET_ID);
  });
});
