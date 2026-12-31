/** The plan of a statement: read without running it, on a connection of its own. */
import { expect, test } from "bun:test";
import { charsetOf } from "../../src/charset";
import { MAX_FIELD_BYTES } from "../../src/connection-options";
import { PLAN_MAX_BYTES, shownPlan } from "../../src/plan";
import { secretForms } from "../../src/server-text";
import { connected, until } from "../helpers/connected";
import { PASSWORD } from "../helpers/endpoint";
import { refusalOf, rowsOf } from "../helpers/served";
import { text } from "../helpers/wire";

const planned = (plan: string) =>
  connected(undefined, {
    intercept: ({ fn }) => (fn === 24 ? Buffer.concat([Buffer.alloc(4), text(plan)]) : undefined),
  });

test("a statement is planned and not run, and what that opened is rolled back", async () => {
  const { broker, on } = await planned(`\nJoin graph segments:\r\n  seg[0]: [0]\n`);
  const { results, pageApplied } = await on.execute("DELETE FROM t", { plan: true });
  expect(pageApplied).toBe(false);
  expect(results[0]?.columns).toEqual([{ name: "Plan", type: "STRING" }]);
  expect(await rowsOf(results[0])).toEqual([["Join graph segments:"], ["  seg[0]: [0]"]]);
  await until(() => broker.connections.open === 1);
  const own = broker.requests.filter(({ session }) => session === 2);
  expect(own.map(({ fn }) => fn)).toEqual([2, 3, 24, 6, 1, 31]);
  // PREPARE and EXECUTE both ask for the plan alone, neither commits, and the end is a rollback.
  expect([own[0]?.args[1]?.[0], own[0]?.args[2]?.[0], own[1]?.args[1]?.[0], own[1]?.args[6]?.[0]]).toEqual([
    4, 0, 12, 0,
  ]);
  expect(own[4]?.args[0]?.[0]).toBe(2);
});

test("a plan that holds the password is not shown", async () => {
  const { on } = await planned(`seg[0]: '${PASSWORD}'`);
  const { results } = await on.execute("SELECT 1 FROM t", { plan: true });
  expect(JSON.stringify(await rowsOf(results[0]))).not.toContain(PASSWORD);
});

test("a statement without a plan is refused before a connection is opened", async () => {
  const { broker, on } = await planned("x");
  for (const statement of ["CREATE TABLE t (a INT)", "CALL p()", "(((", ""]) {
    // oxlint-disable-next-line no-await-in-loop -- one statement follows another.
    expect((await refusalOf(on.execute(statement, { plan: true }))).kind).toBe("refused-before-send");
  }
  expect(broker.connections.made).toBe(1);
  await on.execute("((SELECT 1) UNION (SELECT 2))", { plan: true });
});

test("the plan's whole lines within the bound are shown, and what follows is said", async () => {
  const line = `${"x".repeat(1_023)}\n`;
  const { on } = await planned(line.repeat(1_025));
  const lines = await rowsOf((await on.execute("SELECT 1", { plan: true })).results[0]);
  expect(lines).toHaveLength(1_025);
  expect(lines.at(-2)).toEqual(["x".repeat(1_023)]);
  expect(lines.at(-1)).toEqual(["The plan goes on: Studio shows the lines of its first 1 MiB."]);
  const { on: whole } = await planned(line.repeat(1_023));
  expect(await rowsOf((await whole.execute("SELECT 1", { plan: true })).results[0])).toHaveLength(1_023);
});

test("no part of a password that stands across the bound is shown, however it is escaped", () => {
  // As long as a password can be, and of characters that each form writes longer.
  const password = `"\\/${"%&".repeat(14)}`;
  expect(password).toHaveLength(MAX_FIELD_BYTES);
  const written = secretForms([password]).flatMap((form) => {
    const readings = [form];
    // JSON in JSON doubles its backslashes. The other way writes each backslash as its number, six times as long.
    for (let level = 1; level <= 8; level++) readings.push(JSON.stringify(readings.at(-1)).slice(1, -1));
    const byNumber = (text: string): string =>
      [...text].map((each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    return [...readings, byNumber(form), byNumber(byNumber(form)), byNumber(byNumber(byNumber(form)))];
  });
  const start = "first line\nseg[0]: ";
  for (const text of written) {
    for (const inside of [1, Math.floor(text.length / 2), text.length - 1]) {
      const filler = "y".repeat(PLAN_MAX_BYTES - start.length - inside);
      const plan = Buffer.from(`${start}${filler}${text}\nlast line\n`);
      const shown = shownPlan(plan, { forms: secretForms([password]), charset: charsetOf("utf-8") });
      expect(shown).toEqual(["first line", "The plan goes on: Studio shows the lines of its first 1 MiB."]);
    }
  }
});

test("one that fails, or is stopped, leaves no connection", async () => {
  const { broker, on } = await connected((statement) =>
    statement === "SELECT BAD" ? { prepareError: { code: -493, message: "no" } } : { preparesFor: 5_000 },
  );
  expect((await refusalOf(on.execute("SELECT BAD", { plan: true }))).message).toBe("no");
  const late = on.execute("SELECT SLOW", { plan: true }, { signal: AbortSignal.timeout(150) });
  expect((await refusalOf(late)).kind).toBe("timeout");
  await until(() => broker.connections.open === 1);
});
