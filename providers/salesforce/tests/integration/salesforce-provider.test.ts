/** The record as Studio's host calls it, served through the SDK, on a scripted server over a real socket. */
import { afterEach, describe, expect, test } from "bun:test";
import { salesforceProviderImpl } from "../../src/provider";
import { CONSUMER_SECRET, HOST } from "../helpers/credentials";
import { fakeSalesforce, type SalesforceOptions } from "../helpers/fake-salesforce";
import { describing, field, listed, orgOf } from "../helpers/org";
import { records } from "../helpers/run";
import { callContext, openContext, type Opening, refusalOf, resultOf, served } from "../helpers/served";

const PAGE = { limit: 501, offset: 0 } as const;
const S = "SELECT Id, Name FROM Account";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- one after the other, the session before its server.
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function server(options: SalesforceOptions = {}) {
  const made = await fakeSalesforce(options);
  cleanups.push(() => made.close());
  return made;
}

async function connected(options: SalesforceOptions = {}, opening: Opening = {}) {
  const at = await server(options);
  const impl = served(at.port);
  const { handle } = await impl.open(openContext(opening));
  cleanups.push(() => impl.close(handle, callContext()));
  return {
    at,
    impl,
    handle,
    run: (statement: string, page = PAGE) => impl.console!.execute(handle, { statement, page }, callContext()),
    tree: async (request: object) => impl.objects?.tree?.(handle, request as never, callContext()),
    source: async (path: readonly string[], kind = "standard") =>
      impl.objects?.source?.(handle, { path, kind }, callContext()),
  };
}

test("a description of more than a million characters is cut there, and says so", async () => {
  const text = "x".repeat(1_100_000);
  const { source } = await connected({
    objects: [listed("Account")],
    describes: { Account: describing("Account", { fields: [field("Long__c", "string", { inlineHelpText: text })] }) },
  });
  const [part] = (await source(["Account"]))?.parts ?? [];
  if (part === undefined || !("text" in part)) throw new Error("the source has no text");
  expect(part.text).toHaveLength(1_000_000);
  expect(part.truncated).toBeDefined();
});

describe("the open", () => {
  test("asks for a token and nothing else", async () => {
    const { at } = await connected();
    expect(at.asked()).toEqual(["token"]);
  });

  test("with a wrong secret is refused, and no failure repeats it", async () => {
    const at = await server();
    const password = "another-secret-of-this-test";
    const refused = await refusalOf(served(at.port).open(openContext({ connection: { password } })));
    expect(refused).toMatchObject({ kind: "authentication", message: "Salesforce refused the Consumer Secret." });
    expect(at.asked()).toEqual(["token"]);
  });

  test("of a host that is no My Domain dials nothing", async () => {
    const impl = salesforceProviderImpl();
    for (const host of ["127.0.0.1", "login.salesforce.com", "example.org", `${HOST}.example.org`, `a@${HOST}`]) {
      const context = openContext({ connection: { host } });
      // oxlint-disable-next-line no-await-in-loop -- one host at a time, so a failure names it.
      expect((await refusalOf(impl.open(context))).message).toContain("Nothing was sent.");
      expect((context.socketEgress as unknown as { asked: string[] }).asked).toEqual([]);
    }
  });

  test("without the egress service is refused", async () => {
    const at = await server();
    expect((await refusalOf(served(at.port).open(openContext({ egress: null })))).kind).toBe("config");
    expect(at.sockets.dialled).toBe(0);
  });

  test("that fails leaves no socket", async () => {
    const at = await server();
    await refusalOf(served(at.port).open(openContext({ connection: { password: "wrong" } })));
    // oxlint-disable-next-line no-await-in-loop -- asked again until it holds; the test's own time bounds it.
    while (at.sockets.open > 0) await Bun.sleep(5);
    expect(at.sockets.dialled).toBe(1);
  });
});

describe("a query", () => {
  test("is answered as rows, for an editor that may write and for one that only reads", async () => {
    for (const refuseWrites of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      const { run } = await connected({ queries: { [S]: { records: records(3) } } }, { policy: { refuseWrites } });
      // oxlint-disable-next-line no-await-in-loop -- the same.
      const answer = await run(`${S};`);
      expect(answer.pageApplied).toBe(true);
      // oxlint-disable-next-line no-await-in-loop -- the same.
      expect((await resultOf(answer)).rows).toEqual(records(3).map(({ Id, Name }) => ({ Id, Name })));
      for (const clause of ["FOR VIEW", "UPDATE TRACKING"]) {
        // oxlint-disable-next-line no-await-in-loop -- the same.
        expect(await refusalOf(run(`${S} ${clause}`))).toMatchObject({
          kind: "refused-before-send",
          outcome: "not-sent",
          position: S.length + 2,
        });
      }
    }
  });

  test("that is wrong is told in Salesforce's words, at its place and with its code", async () => {
    const statement = "SELECT Nmae FROM Account WHERE Name = 'Jane Doe'";
    const message = `\n${statement}\n       ^\nERROR at Row:1:Column:8\nNo such column 'Nmae' on entity 'Account'.`;
    const { run } = await connected({
      queries: { [statement]: { answer: { status: 400, body: [{ errorCode: "INVALID_FIELD", message }] } } },
    });
    expect(await refusalOf(run(statement))).toEqual({
      kind: "query",
      engineCode: "INVALID_FIELD",
      position: 8,
      message: "No such column 'Nmae' on entity 'Account'.",
    });
  });

  test("whose later page fails carries the kind of the failure", async () => {
    const { run } = await connected({
      queries: { [S]: { records: records(300), batch: 100 } },
      interrupt: ({ operation }) =>
        operation === "more" ? { status: 403, body: [{ errorCode: "FORBIDDEN", message: "no" }] } : undefined,
    });
    expect((await refusalOf(resultOf(await run(S)))).kind).toBe("permission");
  });

  test("takes no longer than the connection's time for a statement", async () => {
    const { run } = await connected(
      { interrupt: ({ operation }) => (operation === "query" ? "silent" : undefined) },
      { statementTimeoutMs: 1_000 },
    );
    expect(await refusalOf(run(S))).toMatchObject({
      kind: "timeout",
      message: "Salesforce did not answer within 1 seconds.",
    });
  });
});

test("an unquoted word of a person's stands in no failure, health answer, panel or check", async () => {
  const statement = "SELECT Id FROM Account WHERE Name = Doe";
  const { impl, handle } = await connected({
    queries: {
      [statement]: {
        answer: { status: 400, body: [{ errorCode: "MALFORMED_QUERY", message: "unexpected token: 'Doe'" }] },
      },
    },
  });
  const refused = await impl.console!.execute(handle, { statement, page: PAGE }, callContext()).then(
    () => undefined,
    (error: unknown) => error as Error,
  );
  // Studio's log takes the message it shows, and may take an error's other members.
  expect(refused?.message).toBe("unexpected token: '...'");
  const members = Reflect.ownKeys(refused as object).map((key) => [String(key), (refused as never)[key]]);
  const others = [
    await impl.health(handle, callContext()),
    await impl.monitoring?.panel?.(handle, { panel: "overview" }, callContext()),
    await impl.testConnection?.check?.(handle, callContext()),
  ];
  expect(JSON.stringify([members, others])).not.toContain("Doe");
});

describe("the tree", () => {
  const org: SalesforceOptions = {
    objects: [
      listed("Contact"),
      listed("Account"),
      listed("Thing__c"),
      listed("Rule__mdt"),
      listed("AccountHistory", { associateEntityType: "History" }),
    ],
    describes: {
      ...orgOf(["Account", "Contact"]).describes,
      Thing__c: describing("Thing__c", {
        fields: [
          field("Id", "id", { nillable: false }),
          field("Account__c", "reference", { referenceTo: ["Account"] }),
        ],
      }),
    },
  };

  test("has four folders with their numbers and their objects", async () => {
    const { tree } = await connected(org);
    expect(await tree({ action: "count", container: [] })).toEqual({
      counts: { standard: { count: 2 }, custom: { count: 1 }, setting: { count: 1 }, related: { count: 1 } },
    });
    expect(await tree({ action: "list", container: [], kind: "standard" })).toEqual({
      objects: [
        { path: ["Account"], name: "Account", kind: "standard" },
        { path: ["Contact"], name: "Contact", kind: "standard" },
      ],
    });
  });

  test("of a user who may read nothing says what to do", async () => {
    const { tree } = await connected({ objects: [] });
    const counts = (await tree({ action: "count", container: [] })) as { counts: Record<string, unknown> };
    expect(counts.counts.custom).toEqual({ unavailable: expect.stringContaining("may read no object") });
  });

  test("describes an object with its key, its foreign key and its source", async () => {
    const { tree, source } = await connected(org);
    const detail = {
      path: ["Thing__c"],
      columns: [
        { name: "Id", type: "id", nullable: false, isPrimary: true },
        { name: "Account__c", type: "reference(Account)", nullable: true, isPrimary: false },
      ],
      indexes: [{ name: "Id", columns: ["Id"], unique: true, constraint: "primary-key" }],
      foreignKeys: [
        { columnName: "Account__c", referencedTable: "Account", referencedPath: ["Account"], referencedColumn: "Id" },
      ],
    };
    expect(await tree({ action: "describe", path: ["Thing__c"], kind: "custom" })).toEqual({ detail } as never);
    expect(await tree({ action: "describeMany", container: [], kind: "custom" })).toEqual({
      details: [detail],
    } as never);
    const document = await source(["Thing__c"], "custom");
    expect(document).toMatchObject({
      path: ["Thing__c"],
      kind: "custom",
      parts: [{ id: "description", language: "json", form: "partial", origin: "rendered" }],
    });
    expect(JSON.stringify(document)).toContain("The Thing__c");
  });

  test("tells an object that is not there, and names no path Salesforce would read otherwise", async () => {
    const { at, tree } = await connected(org);
    const describe = (...path: string[]) => refusalOf(tree({ action: "describe", path, kind: "standard" }));
    expect((await describe("Gone")).message).toBe("The org has no such object, or the user may not see it.");
    const sent = at.requests.length;
    for (const path of [["../query"], ["Account", "Contact"], ["a/b"]]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time.
      expect((await describe(...path)).message).toContain("Nothing was sent.");
    }
    expect(at.requests).toHaveLength(sent);
  });
});

test("nothing an answer or a failure says holds the secret or a token", async () => {
  const echo = `Bearer 00Dexample!a-token-of-this-test-1 ${CONSUMER_SECRET}`;
  const { impl, handle, run, tree } = await connected({
    interrupt: ({ operation }) =>
      operation === "token" || operation === "versions"
        ? undefined
        : { status: 400, body: [{ errorCode: "OTHER", message: echo }] },
  });
  const said = [
    await refusalOf(run(S)),
    await refusalOf(tree({ action: "count", container: [] })),
    await refusalOf(tree({ action: "describe", path: ["A"], kind: "standard" })),
    await refusalOf(tree({ action: "describeMany", container: [], kind: "custom" })),
  ].map(({ message }) => message);
  said.push(JSON.stringify(await impl.testConnection?.check?.(handle, callContext())));
  for (const text of said) {
    expect(text).not.toContain("a-token-of-this-test");
    expect(text).not.toContain(CONSUMER_SECRET);
  }
});
