/** The edit of a Presto view's definition: what is offered, what a plan refuses, and what an apply sends. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  EDIT_CHARACTER_LIMIT,
  type EditApplyAnswer,
  type EditCurrentAnswer,
  type EditPlanAnswer,
} from "@libredb/provider-sdk/calls";
import {
  openSession as openOn,
  type OpenOptions,
  type PrestoCoordinator,
  prestoCoordinator,
  refusalOf,
  rowsOf,
} from "../helpers/presto-coordinator";

const PATH = ["memory", "app", "names"];
const ADDRESS = { path: PATH, kind: "view", partId: "definition" };
const SHOW = 'SHOW CREATE VIEW "memory"."app"."names"';
const OWNER = `SELECT view_owner AS "owner" FROM "memory".information_schema.views WHERE table_schema = 'app' AND table_name = 'names'`;
const TEXT = "CREATE VIEW memory.app.names SECURITY DEFINER AS\nSELECT name\nFROM\n  memory.app.orders";
const EDITED = TEXT.replace("SELECT name", "SELECT name, id");
const SENT = EDITED.replace("CREATE VIEW", "CREATE OR REPLACE VIEW");

let presto: PrestoCoordinator;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(async () => {
  presto = await prestoCoordinator();
  printed(TEXT);
  ownedBy("libredb");
});

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  await presto.close();
});

/** Has the server print `text` for the view. */
function printed(text: string): void {
  presto.scripts.set(SHOW, rowsOf(["Create View"], [text]));
}

/** Has the server name `owner` as the one the view runs as. */
function ownedBy(owner: string | null): void {
  presto.scripts.set(OWNER, rowsOf(["owner"], [owner]));
}

async function openSession(options: OpenOptions = {}) {
  const session = await openOn(presto, options);
  cleanups.push(session.close);
  return {
    ...session,
    plan: (text: string) => session.edit({ action: "plan", ...ADDRESS, text }) as Promise<EditPlanAnswer>,
    current: () => session.edit({ action: "current", ...ADDRESS }) as Promise<EditCurrentAnswer>,
    /** Applies `plan` as Studio hands a stored one back. */
    apply: (plan: EditPlanAnswer) => {
      if (!plan.built) throw new Error("no plan was built");
      const { strategy, unit, session: pins, revision, consequences } = plan;
      const request = { action: "apply", ...ADDRESS, strategy, unit, session: pins, revision, consequences } as const;
      return session.edit(request) as Promise<EditApplyAnswer>;
    },
  };
}

const failure = (
  message: string,
  errorName = "SYNTAX_ERROR",
  errorLocation?: { lineNumber: number; columnNumber: number },
) => ({
  error: { errorName, errorType: "USER_ERROR", message, ...(errorLocation === undefined ? {} : { errorLocation }) },
});

describe("the source of a view", () => {
  test.each(["DEFINER", "INVOKER"])("offers its edit where the server prints SECURITY %s", async (security) => {
    printed(TEXT.replace("DEFINER", security));
    const { source } = await openSession();
    expect((await source(PATH, "view")).parts[0]).toMatchObject({ edit: { offered: true } });
  });

  test("says why it offers none where the server prints no such clause", async () => {
    printed(TEXT.replace(" SECURITY DEFINER", ""));
    const { source, plan } = await openSession();
    const reason =
      "This server's text of a view does not say whose rights it runs with, so an edit could change them. Run your own CREATE OR REPLACE VIEW in the editor.";
    expect((await source(PATH, "view")).parts[0]).toMatchObject({ edit: { offered: false, reason } });
    expect(await plan(EDITED)).toMatchObject({ built: false, refusal: { refusal: "unsupported", sentence: reason } });
  });
});

describe("a plan", () => {
  test("is the server's own text with OR REPLACE put into it, and reads the view and its owner", async () => {
    const { plan } = await openSession();
    const answer = await plan(EDITED);
    expect(answer).toMatchObject({
      built: true,
      strategy: "replace-in-place-statement",
      unit: { medium: "statement", steps: [{ text: SENT }] },
      revision: { check: "compared", basis: "SHOW CREATE VIEW", scope: "server" },
      preimage: { text: TEXT },
      consequences: [],
      session: [],
    });
    expect(presto.taken()).toEqual([SHOW, OWNER]);
  });

  test.each([
    ["the name in other case and in quotes", EDITED.replace("memory.app.names", 'MEMORY."App" . "NAMES"')],
    ["comments between the words", EDITED.replace("VIEW memory", "/* a */ VIEW -- b\n memory")],
    ["the other kind of security", TEXT.replace("DEFINER", "INVOKER")],
  ])("is built for a text with %s", async (_, text) => {
    const { plan } = await openSession();
    expect((await plan(text)).built).toBe(true);
  });

  const identity = (text: string) => ({
    built: false,
    refusal: { refusal: "identity", sentence: expect.stringContaining(text) },
  });

  test.each([
    ["is the same", TEXT, { built: false, refusal: { refusal: "definition" } }],
    ["begins with another word", `ALTER ${EDITED}`, identity('it begins with "ALTER"')],
    ["is empty", " ", identity("does not begin with CREATE")],
    ["creates a table", EDITED.replace("VIEW", "TABLE"), identity("CREATE VIEW memory.app.names")],
    ["holds the clause already", SENT, identity("adds the OR REPLACE itself")],
    ["names another view", EDITED.replace("names", "others"), identity("names memory.app.others")],
    ["names another schema", EDITED.replace("memory.app.names", "memory.other.names"), identity("memory.other.names")],
    ["names another catalog", EDITED.replace("memory.app.names", "hive.app.names"), identity("hive.app.names")],
    ["names a view in quotes that hold a dot", EDITED.replace("app.names", '"app.names"'), identity("CREATE VIEW")],
    ["names the view with no catalog", EDITED.replace("memory.app.names", "app.names"), identity("CREATE VIEW")],
    [
      "leaves out whose rights it runs with",
      EDITED.replace(" SECURITY DEFINER", ""),
      identity("Write SECURITY DEFINER"),
    ],
    [
      "holds the clause in a comment",
      EDITED.replace("SECURITY DEFINER", "/* SECURITY DEFINER */"),
      identity("Write SECURITY"),
    ],
    ["asks for another security", EDITED.replace("DEFINER", "OWNER"), identity("CREATE VIEW")],
  ])("is refused for a text that %s, with nothing written", async (_, text, expected) => {
    const { plan } = await openSession();
    expect(await plan(text)).toMatchObject({ ...expected, refusal: { ...expected.refusal, at: { within: "none" } } });
    expect(presto.taken()).toEqual([SHOW]);
  });

  test("is refused for a view whose text the pane had to cut", async () => {
    printed(`${TEXT}-- ${"a".repeat(EDIT_CHARACTER_LIMIT)}`);
    const { plan } = await openSession();
    expect(await plan(EDITED)).toMatchObject({ built: false, refusal: { refusal: "guard" } });
  });

  test("of a view that is not there fails", async () => {
    presto.scripts.set(SHOW, failure("line 1:1: View 'memory.app.names' does not exist"));
    const { plan } = await openSession();
    expect((await refusalOf(plan(EDITED))).message).toBe("No Presto view named memory.app.names");
  });
});

describe("the owner of a view", () => {
  const taken = [{ loses: "transfers-security-principal", fact: { source: "information_schema.views.view_owner" } }];

  test.each([
    ["another user", "alice"],
    ["a user whose name differs by its case", "LibreDB"],
  ])("is told by the plan where it is %s, since the view then runs as the connection's", async (_, owner) => {
    ownedBy(owner);
    const { plan, apply } = await openSession();
    const answer = await plan(EDITED);
    expect(answer).toMatchObject({ built: true, consequences: taken });
    expect(answer.built && answer.consequences[0]?.fact.observed).toBe(owner);
    expect(await apply(answer)).toMatchObject({ outcome: "applied" });
  });

  test("is compared with the user the connection names", async () => {
    ownedBy("alice");
    const { plan } = await openSession({ connection: { user: "alice" } });
    expect(await plan(EDITED)).toMatchObject({ built: true, consequences: [] });
  });

  test.each([
    ["is made to run with its reader's rights", TEXT, TEXT.replace("DEFINER", "INVOKER")],
    ["ran with its reader's rights", TEXT.replace("DEFINER", "INVOKER"), EDITED],
    ["runs with its reader's rights", TEXT.replace("DEFINER", "INVOKER"), EDITED.replace("DEFINER", "INVOKER")],
  ])("is not asked for a view that %s, which hands on nobody's", async (_, before, text) => {
    printed(before);
    ownedBy(null);
    const { plan, apply } = await openSession();
    const answer = await plan(text);
    expect(answer).toMatchObject({ built: true, consequences: [] });
    expect(await apply(answer)).toMatchObject({ outcome: "applied" });
    expect(presto.taken()).not.toContain(OWNER);
  });

  const unread = [
    ["is not named", rowsOf(["owner"], [null])],
    ["is not listed", { ...rowsOf(["owner"]), pages: [[]] }],
    ["may not be read", failure("Access Denied", "PERMISSION_DENIED")],
  ] as const;

  test.each(unread)("refuses the plan in words where it %s", async (_, script) => {
    presto.scripts.set(OWNER, script);
    const { plan } = await openSession();
    expect(await plan(EDITED)).toMatchObject({
      built: false,
      refusal: { refusal: "unsupported", sentence: expect.stringContaining("the owner of memory.app.names") },
    });
  });

  test.each(unread)("refuses the apply in words where it %s any more", async (_, script) => {
    const { plan, apply } = await openSession();
    const answer = await plan(EDITED);
    presto.taken();
    presto.scripts.set(OWNER, script);
    expect(await apply(answer)).toMatchObject({
      outcome: "refused",
      refusal: { refusal: "guard", sentence: expect.stringContaining("the owner of memory.app.names") },
    });
    expect(presto.taken()).toEqual([SHOW, OWNER]);
  });

  test.each([
    ["libredb", "alice"],
    ["alice", "bob"],
    ["alice", "libredb"],
  ])(
    "that moved from %s to %s since the plan refuses the apply, which names both, with nothing written",
    async (before, after) => {
      ownedBy(before);
      const { plan, apply } = await openSession();
      const answer = await plan(EDITED);
      presto.taken();
      ownedBy(after);
      expect(await apply(answer)).toEqual({
        outcome: "refused",
        refusal: {
          refusal: "guard",
          sentence: `the view memory.app.names ran as ${before} when this edit was planned and runs as ${after} now, so the plan no longer says whose rights it takes away. Nothing was written: open the view again and edit it from there`,
          at: { within: "none" },
        },
      });
      expect(presto.taken()).toEqual([SHOW, OWNER]);
    },
  );

  test("is found for an address in another case, which the server compares as it is written", async () => {
    ownedBy("alice");
    presto.scripts.set('SHOW CREATE VIEW "memory"."App"."NAMES"', rowsOf(["Create View"], [TEXT]));
    const { edit } = await openSession();
    const address = { ...ADDRESS, path: ["memory", "App", "NAMES"] };
    expect(await edit({ action: "plan", ...address, text: EDITED })).toMatchObject({
      built: true,
      consequences: [{ fact: { observed: "alice" } }],
    });
  });
});

describe("the current text", () => {
  test("is the view's, and empty for one that is not there", async () => {
    const { current } = await openSession();
    expect((await current()).current).toMatchObject({ text: TEXT });
    presto.scripts.set(SHOW, failure("line 1:1: View 'memory.app.names' does not exist"));
    expect((await current()).current).toMatchObject({ text: "" });
    presto.scripts.set(SHOW, failure("Access Denied", "PERMISSION_DENIED"));
    expect((await refusalOf(current())).message).toContain("Access Denied");
  });
});

describe("an apply", () => {
  test("reads the view again, sends the plan's text with no catalog and no schema, and answers the new revision", async () => {
    const session = await openSession({ connection: { database: "memory", schema: "other" } });
    const plan = await session.plan(EDITED);
    presto.taken();
    const write = Promise.withResolvers<void>();
    presto.holds.set(`GET ${SENT}#1`, write.promise);
    const applied = session.apply(plan);
    await presto.came(`GET ${SENT}#1`);
    printed(EDITED);
    write.resolve();
    const answer = await applied;

    expect(answer).toMatchObject({ outcome: "applied", revision: { check: "compared", basis: "SHOW CREATE VIEW" } });
    expect(plan.built && answer.outcome === "applied" && answer.revision).not.toEqual(plan.built && plan.revision);
    const [before, , sent, after] = presto.submissions;
    expect(presto.submissions.map(({ statement }) => statement)).toEqual([SHOW, OWNER, SENT, SHOW]);
    expect(before?.headers).toMatchObject({ "x-presto-catalog": "memory", "x-presto-schema": "other" });
    expect(after?.headers).toMatchObject({ "x-presto-catalog": "memory" });
    expect(Object.keys(sent?.headers ?? {}).filter((name) => /catalog|schema/.test(name))).toEqual([]);
  });

  test.each([
    ["moved", rowsOf(["Create View"], [TEXT.replace("name", "id")]), TEXT.replace("name", "id")],
    ["is gone", failure("line 1:1: View 'memory.app.names' does not exist"), ""],
  ])("writes nothing over a view that %s since the plan", async (_, script, text) => {
    const session = await openSession();
    const plan = await session.plan(EDITED);
    presto.taken();
    presto.scripts.set(SHOW, script);
    expect(await session.apply(plan)).toMatchObject({
      outcome: "conflict",
      conflict: "object-changed",
      current: { text },
    });
    expect(presto.taken()).toEqual([SHOW]);
  });

  test("tells the server's refusal with its place in the reader's own text", async () => {
    const session = await openSession();
    const plan = await session.plan(EDITED);
    presto.scripts.set(
      SENT,
      failure("line 4:3: Schema must be specified when session schema is not set", "SYNTAX_ERROR", {
        lineNumber: 4,
        columnNumber: 3,
      }),
    );
    expect(await session.apply(plan)).toMatchObject({
      outcome: "refused",
      refusal: { refusal: "definition", code: "SYNTAX_ERROR", at: { within: "user", line: 4, column: 3 } },
    });
    // On the first line the place is counted without the words this package put in.
    presto.scripts.set(SENT, failure("line 1:28: no", "SYNTAX_ERROR", { lineNumber: 1, columnNumber: 28 }));
    expect(await session.apply(plan)).toMatchObject({ refusal: { at: { within: "user", line: 1, column: 17 } } });
  });

  test("tells an unknown outcome where the server's answer never came", async () => {
    const session = await openSession();
    const plan = await session.plan(EDITED);
    presto.scripts.set(SENT, failure("Query was canceled", "USER_CANCELED"));
    expect(await session.apply(plan)).toMatchObject({ outcome: "interrupted", committed: "unknown" });
  });

  test("tells a view that was replaced and could not be read again as applied", async () => {
    const session = await openSession();
    const plan = await session.plan(EDITED);
    const write = Promise.withResolvers<void>();
    presto.holds.set(`GET ${SENT}#1`, write.promise);
    const applied = session.apply(plan);
    await presto.came(`GET ${SENT}#1`);
    presto.scripts.set(SHOW, failure("Access Denied", "PERMISSION_DENIED"));
    write.resolve();
    expect(await applied).toMatchObject({ outcome: "applied", revision: { check: "unavailable" } });
  });

  test.each([
    ["another view", SENT.replace("names", "others")],
    ["no view", "DROP TABLE memory.app.names"],
    ["a view with no word of its security", SENT.replace(" SECURITY DEFINER", "")],
  ])("refuses a plan that writes %s, which this package never built", async (_, text) => {
    const session = await openSession();
    const plan = await session.plan(EDITED);
    if (!plan.built || plan.unit.medium !== "statement") throw new Error("no plan was built");
    const language = plan.unit.steps[0].language;
    const step = { text, language, segments: [{ from: "provider", text }] } as const;
    presto.taken();
    const forged = { ...plan, unit: { medium: "statement", steps: [step] } } as const;
    expect((await refusalOf(session.apply(forged))).message).toContain("does not replace");
    expect(presto.taken()).toEqual([SHOW]);
  });
});

test("a read-only connection reads the text, and refuses the plan and the apply with nothing sent", async () => {
  const plan = await (await openSession()).plan(EDITED);
  const session = await openSession({ policy: { refuseWrites: true } });
  const refused = {
    kind: "refused-before-send",
    message:
      "A definition is not changed here. This connection is read-only: turn off Read-only in its settings to write.",
  };
  expect(await refusalOf(session.plan(EDITED))).toMatchObject(refused);
  expect(await refusalOf(session.apply(plan))).toMatchObject(refused);
  expect(presto.requests).toEqual([]);
  expect((await session.current()).current).toMatchObject({ text: TEXT });
});
