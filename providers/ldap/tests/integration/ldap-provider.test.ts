/** The record as Studio's host calls it: each call it offers, its failures, and the life of a session. */
import { describe, expect, test } from "bun:test";
import { passThroughEgress, throwingEgress } from "../helpers/egress";
import { BASE, type DirectoryEntry, ROOT, resultAnswer, type Script } from "../helpers/ldap-server";
import { ANONYMOUS, PASSWORD, scripted, SIGN_IN, until } from "../helpers/line";
import { SUBSCHEMA } from "../helpers/schema";
import { callContext, openContext, type Opening, refusalOf, served } from "../helpers/served";
import { session } from "../helpers/session";

const person = (uid: string, attributes: DirectoryEntry["attributes"] = {}): DirectoryEntry => ({
  dn: `uid=${uid},ou=people,${BASE}`,
  attributes: { objectClass: ["top", "person"], uid: [uid], ...attributes },
});
const PEOPLE: readonly DirectoryEntry[] = [
  { dn: BASE, attributes: { objectClass: ["domain"], hasSubordinates: ["TRUE"] } },
  { dn: `ou=people,${BASE}`, attributes: { objectClass: ["organizationalUnit"], hasSubordinates: ["TRUE"] } },
  ...["a", "b", "c"].map((uid) => person(uid, { mail: [`${uid}@example.test`], userPassword: ["a-word-nobody-sees"] })),
  SUBSCHEMA,
];
const DIRECTORY: Script = { entries: PEOPLE };
const opening = (connection: Readonly<Record<string, string>>): Opening => ({
  connection: { ...SIGN_IN, ...connection },
});

describe("a run of the editor", () => {
  test("searches below the server's own context and answers columns as the entries bring them", async () => {
    const { run, server } = await session(DIRECTORY);
    const read = await run("ldapsearch '(uid=*)' uid mail");
    expect(read).toMatchObject({ columns: ["dn", "uid", "mail"], rowCount: 3, notices: [] });
    expect(read.rows[0]).toEqual({ dn: `uid=a,ou=people,${BASE}`, uid: "a", mail: "a@example.test" });
    expect(server.searches().at(-1)).toMatchObject({
      base: BASE,
      scope: 2,
      sizeLimit: 0,
      timeLimit: 60,
      page: { size: 500 },
    });
  });

  test("asks for small pages where an entry may be a large one", async () => {
    const { run, server } = await session(DIRECTORY);
    for (const words of ["", "'(uid=*)' '*'", "'(uid=*)' +", "'(uid=*)' @person"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      await run(`ldapsearch ${words}`);
      expect(server.searches().at(-1)?.page?.size).toBe(100);
    }
  });

  test("asks for the server's own entries at once, and for those of a naming context by pages", async () => {
    const own = Array.from({ length: 250 }, (_, at) => ({ dn: `cn=p${at},cn=config`, attributes: { cn: [`p${at}`] } }));
    const { run, server } = await session({ entries: [...PEOPLE, { dn: "cn=config", attributes: {} }, ...own] });
    const text = "ldapsearch -b cn=config '(cn=p*)'";
    const first = await run(text, { limit: 101, offset: 0 });
    const last = await run(text, { limit: 101, offset: 200 });
    expect([first.rows.length, first.rowCount, last.rows.length]).toEqual([101, 250, 50]);
    expect(
      server
        .searches()
        .slice(1)
        .map(({ page }) => page),
    ).toEqual([undefined]);
    for (const base of ["", "dc=test", `o=x,${BASE.replace("example", "other")}`]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      await run(`ldapsearch -b '${base}' -s base`).catch(() => undefined);
      expect(server.searches().at(-1)?.page).toBeUndefined();
    }
    await run(`ldapsearch -b 'OU=People, ${BASE.toUpperCase()}'`).catch(() => undefined);
    expect(server.searches().at(-1)?.page?.size).toBe(100);
  });

  // Security: what a server sends of a closed attribute is in no cell and no column.
  test("shows no closed attribute that the server sent", async () => {
    const { run } = await session(DIRECTORY);
    for (const text of ["ldapsearch", "ldapsearch '(uid=*)' '*' +"]) {
      // oxlint-disable-next-line no-await-in-loop -- one run after the other.
      const read = await run(text);
      expect(JSON.stringify(read)).not.toContain("a-word-nobody-sees");
      expect(read.columns).not.toContain("userPassword");
      expect(read.notices).toContain("Attributes with password data were left out: userPassword.");
    }
  });

  test.each([
    [{}, {}, BASE],
    [{}, { database: `ou=people,${BASE}` }, `ou=people,${BASE}`],
    [{ root: { ...ROOT, namingContexts: ["dc=a", "dc=b"], defaultNamingContext: [BASE] } }, {}, BASE],
  ] as const)("takes the base from the connection, then from the server", async (script, fields, base) => {
    const { run, server } = await session({ ...DIRECTORY, ...script }, opening(fields));
    await run("ldapsearch uid");
    expect(server.searches().at(-1)?.base).toBe(base);
  });

  test("names the contexts where there are several, and says where there is none", async () => {
    const several = await session({ root: { ...ROOT, namingContexts: ["dc=a", "dc=b"] } });
    expect(await refusalOf(several.run("ldapsearch"))).toEqual({
      kind: "refused-before-send",
      outcome: "not-sent",
      message: "This server has several naming contexts. Write one behind -b: dc=a, dc=b. Nothing was sent.",
    });
    const none = await session({ root: {} });
    expect((await refusalOf(none.run("ldapsearch"))).message).toStartWith("The server names no naming context");
  });

  test("without an entry says that the server may hide some, and what the schema says of the filter", async () => {
    const { run } = await session(DIRECTORY);
    expect(await run("ldapsearch '(cn=nobody)'")).toMatchObject({
      rows: [],
      rowCount: 0,
      notices: ["No entry was found. A directory also answers so where this sign-in may not read the entries."],
    });
    const { notices } = await run("ldapsearch '(&(nobody=a)(member=b*)(cn=c*))'");
    expect(notices.slice(1)).toEqual([
      "The schema has no attribute nobody. Check how it is written.",
      "The schema has no rule for parts of a value of member, so a filter with * may match nothing.",
    ]);
  });

  test("of one entry that did not come says so in its own words", async () => {
    const { run } = await session({ answers: ({ id, base }) => (base === "dc=x" ? resultAnswer(id, 0x65) : "usual") });
    expect((await run("ldapsearch -b dc=x -s base")).notices).toEqual([
      "The server answered without this entry: it is not there, or this sign-in may not read it.",
    ]);
  });

  test("that is refused has its place in the text, and frees its name", async () => {
    const { run } = await session(DIRECTORY);
    for (let round = 0; round < 2; round += 1) {
      // oxlint-disable-next-line no-await-in-loop -- the same name again.
      expect(await refusalOf(run("ldapsearch '(cn=a'", undefined, "one"))).toMatchObject({
        kind: "refused-before-send",
      });
    }
    expect((await run("ldapsearch", undefined, "one")).rows.length).toBeGreaterThan(0);
  });

  test("goes on with the next page on its own connection", async () => {
    const many = Array.from({ length: 250 }, (_, at) => person(`p${at}`));
    const { run, server } = await session({ entries: [PEOPLE[0] as DirectoryEntry, ...many] });
    const text = "ldapsearch '(uid=*)'";
    const first = await run(text, { limit: 101, offset: 0 });
    const second = await run(text, { limit: 101, offset: 100 });
    const third = await run(text, { limit: 101, offset: 200 });
    const names = [...first.rows.slice(0, 100), ...second.rows.slice(0, 100), ...third.rows].map(({ dn }) => dn);
    expect(names).toEqual(many.map(({ dn }) => dn));
    expect([first.rowCount, second.rowCount, third.rowCount]).toEqual([undefined, 250, 250]);
    expect(server.connections).toBe(1);
  });

  test("is stopped by its name", async () => {
    const { run, server, provider, handle } = await session({
      ...DIRECTORY,
      answers: ({ filter }) => (filter.tag === 0xa3 ? "silent" : "usual"),
    });
    const waiting = refusalOf(run("ldapsearch '(cn=slow)'", undefined, "slow"));
    await until(() => server.searches().length === 2);
    expect(await provider.console?.cancel?.(handle, { runId: "another" }, callContext())).toEqual({ cancelled: false });
    expect(await provider.console?.cancel?.(handle, { runId: "slow" }, callContext())).toEqual({ cancelled: true });
    expect(await waiting).toMatchObject({ kind: "cancelled", message: "The run was stopped." });
    await until(() => server.open === 0);
    expect((await run("ldapsearch uid")).rows.length).toBeGreaterThan(0);
  });

  test("ends at the statement timeout of the connection, and says that it was this bound", async () => {
    const { run } = await session(
      { ...DIRECTORY, answers: ({ filter }) => (filter.tag === 0xa3 ? "silent" : "usual") },
      { statementTimeoutMs: 60 },
    );
    expect(await refusalOf(run("ldapsearch '(cn=slow)'"))).toMatchObject({
      kind: "timeout",
      message: "The server did not answer within the statement timeout of 0.06 s.",
    });
  });
});

describe("an open", () => {
  const refused = async (script: Script, more: Opening = {}) => {
    const server = await scripted(script);
    return { ...(await refusalOf(served().open(openContext(server.port, more)))), server };
  };

  test("signs in and reads what the server tells of itself", async () => {
    const { server } = await session(DIRECTORY);
    expect(server.names()).toEqual(["bind", "search"]);
    expect(server.requests[1]).toMatchObject({ base: "", scope: 0 });
  });

  test("with a wrong password sends it once and ends its connection", async () => {
    // A refused password is known to the process, so no other test signs in with it.
    const connection = { ...SIGN_IN, password: `${PASSWORD}-of-this-test` };
    const { kind, message, server } = await refused(
      {
        answers: ({ id, name }) =>
          name === "bind" ? resultAnswer(id, 0x61, { code: 49, text: connection.password }) : "usual",
      },
      { connection },
    );
    expect(kind).toBe("authentication");
    expect(message).toStartWith("The server refused User or Password.");
    expect(message).not.toContain(PASSWORD);
    expect(server.names()).toEqual(["bind"]);
    await until(() => server.open === 0);
  });

  test("of a server that shows nothing to this sign-in works, and says so where something is asked for", async () => {
    const { run } = await session({
      answers: ({ id, name }) => (name === "search" ? resultAnswer(id, 0x65) : "usual"),
    });
    expect((await refusalOf(run("ldapsearch"))).message).toStartWith("The server names no naming context");
  });

  // Security: the service decides on the address a name leads to, so no other resolver is asked.
  test("reaches a name by the lookup of the egress service", async () => {
    const egress = passThroughEgress();
    const server = await scripted();
    await served().open(openContext(server.port, { egress, connection: { ...ANONYMOUS, host: "localhost" } }));
    expect(egress).toMatchObject({ asked: ["localhost"], resolved: ["localhost"] });
  });

  test("dials through the egress service alone, whose refusal leaves as it is", async () => {
    const server = await scripted();
    const refusal = new Error("This address is blocked.");
    const opened = served().open(openContext(server.port, { egress: throwingEgress(refusal) }));
    expect(await opened.catch((error: unknown) => error)).toBe(refusal);
    expect(await refusalOf(served().open(openContext(server.port, { egress: null })))).toMatchObject({
      kind: "config",
    });
    expect(server.connections).toBe(0);
  });
});

describe("the other calls", () => {
  test("health, the panel and the check are served", async () => {
    const { provider, handle } = await session(DIRECTORY, { connection: ANONYMOUS });
    expect(await provider.health?.(handle, callContext())).toMatchObject({ description: "LDAP" });
    const panel = await provider.monitoring?.panel?.(handle, { panel: "overview" } as never, callContext());
    expect(panel).toMatchObject({ overview: { tableCount: 1, maxConnections: 0 } });
    expect(await provider.testConnection?.check?.(handle, callContext())).toMatchObject({
      cautions: [{ id: "anonymous" }],
    });
  });

  test("the tree, a source and a level are served", async () => {
    const { provider, handle, scan } = await session(DIRECTORY);
    const tree = (request: object) => provider.objects?.tree?.(handle, request as never, callContext());
    expect(await tree({ action: "containers" })).toEqual({ containers: [] });
    expect(await tree({ action: "count", container: [] })).toMatchObject({ counts: { object_class: { count: 6 } } });
    expect(await tree({ action: "list", container: [], kind: "object_class" })).toMatchObject({
      objects: expect.arrayContaining([{ path: ["person"], name: "person", kind: "object_class" }]),
    });
    expect(await tree({ action: "describe", path: ["person"], kind: "object_class" })).toMatchObject({
      detail: { path: ["person"] },
    });
    expect(await tree({ action: "describeMany", container: [], kind: "object_class", limit: 2 })).toMatchObject({
      truncated: { limit: 2 },
    });
    const source = await provider.objects?.source?.(
      handle,
      { path: [`${BASE}/ou=people`], kind: "entry" },
      callContext(),
    );
    expect(source?.parts[0]).toMatchObject({ text: expect.stringContaining(`dn: ou=people,${BASE}`) });
    expect((await scan({ pattern: `${BASE}/` })).keys).toEqual([`${BASE}/ou=people`]);
  });

  test("a close ends every connection, those of held results too", async () => {
    const many = Array.from({ length: 250 }, (_, at) => person(`p${at}`));
    const { run, server, close } = await session({ entries: [PEOPLE[0] as DirectoryEntry, ...many] });
    await run("ldapsearch '(uid=*)'", { limit: 50, offset: 0 });
    await run("ldapsearch '(objectClass=person)'", { limit: 50, offset: 0 });
    expect(server.open).toBe(2);
    await close();
    await until(() => server.open === 0);
  });
});
