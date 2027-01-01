import { describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { readHealth, readOverview } from "../../src/monitoring";
import { readRoot } from "../../src/root";
import { DS389, OPENLDAP } from "../helpers/figures";
import { BASE, type DirectoryEntry, ROOT, resultAnswer, type Script } from "../helpers/ldap-server";
import { ANONYMOUS, failure, type LineOptions, readerOn, SIGN_IN } from "../helpers/line";

async function open(script: Script, options?: LineOptions) {
  const { reader, server } = await readerOn(script, options);
  return { reader, server, root: await readRoot(reader) };
}
const figures = async (script: Script) => {
  const { reader, root } = await open(script);
  const overview = await readOverview(reader, root);
  return { ...overview, metrics: Object.fromEntries((overview.metrics ?? []).map(({ id, value }) => [id, value])) };
};
/** A server that lets nobody read its figures. */
const hiding = (script: Script, code: number): Script => ({
  ...script,
  answers: ({ id, base }) => (/^cn=monitor$/i.test(base) ? resultAnswer(id, 0x65, { code }) : "usual"),
});

describe("the overview", () => {
  test.each([
    ["each in an entry", OPENLDAP, "OpenLDAP: slapd 2.6.15"],
    ["all in one entry", DS389, "389-Directory/3.1.2"],
  ])("has the server's figures, %s", async (_, script, version) => {
    expect(await figures(script)).toEqual({
      version,
      uptime: "1d 2h 3m",
      activeConnections: 7,
      maxConnections: 0,
      databaseSize: "N/A",
      tableCount: 1,
      indexCount: 0,
      metrics: {
        "round-trip": expect.any(Number),
        connections: 7,
        "connections-in-all": 1_234,
        operations: 4_321,
        "entries-sent": 56_789,
        contexts: 1,
      },
    });
  });

  test.each([0, 32, 50, 53])("leaves out what this sign-in may not read, by code %i", async (code) => {
    for (const script of [OPENLDAP, DS389]) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { metrics, uptime } = await figures(hiding(script, code));
      expect(Object.keys(metrics)).toEqual(["round-trip", "contexts"]);
      expect(uptime).toBe("N/A");
    }
  });

  test("leaves out a figure that is no number, and a start behind the present", async () => {
    const odd = (attributes: DirectoryEntry["attributes"]): Script => ({
      ...DS389,
      entries: [{ dn: "cn=monitor", attributes }],
    });
    const read = await figures(
      odd({ currentconnections: ["many"], opscompleted: ["9".repeat(30)], starttime: ["soon"] }),
    );
    expect(Object.keys(read.metrics)).toEqual(["round-trip", "contexts"]);
    expect((await figures(odd({ starttime: ["20270102000000Z"], currenttime: ["20270101000000Z"] }))).uptime).toBe(
      "N/A",
    );
  });

  test("names a domain controller, and the vendor where no version is told", async () => {
    const read = await figures({ root: { ...ROOT, vendorName: ["Samba Team"], dnsHostName: ["dc1.example.test"] } });
    expect(read).toMatchObject({ version: "Samba Team", metrics: { host: "dc1.example.test" } });
    expect((await figures({})).version).toBe("unknown");
  });

  test("is a failure where the connection breaks", async () => {
    const { reader, root } = await open({
      ...OPENLDAP,
      answers: ({ base }) => (base === "cn=Monitor" ? "close" : "usual"),
    });
    expect(await failure(readOverview(reader, root))).toMatchObject({ kind: "connection" });
  });
});

describe("health", () => {
  test.each([
    [OPENLDAP, "OpenLDAP: slapd 2.6.15"],
    [DS389, "389-Directory/3.1.2"],
    [hiding(OPENLDAP, 50), "LDAP"],
  ])("holds the round trip and the version, and no name", async (script, description) => {
    const { reader, root } = await open(script);
    expect(await readHealth(reader, root)).toEqual({
      databaseSize: "N/A",
      cacheHitRatio: "N/A",
      slowQueries: [],
      activeSessions: [],
      description,
      roundTripMs: expect.any(Number),
    });
  });
});

describe("the cautions of a test", () => {
  const cautions = async (script: Script, options?: LineOptions) => {
    const { reader, root } = await open(script, options);
    return (await checkCautions(reader, root)).map(({ id }) => id);
  };

  // Security: who chose to send the password without TLS is told so at each test.
  test.each([
    ["127.0.0.1:389", false],
    ["[::1]:389", false],
    ["localhost:389", false],
    ["ldap.example.test:389", true],
    ["[2001:db8::1]:389", true],
  ])("say of %s without TLS that the password is in clear text: %s", async (display, isSaid) => {
    const { reader, root } = await open(ENTRIES, { connection: SIGN_IN });
    const far = { ...reader, options: { ...reader.options, display } };
    const said = (await checkCautions(far, root)).map(({ id }) => id);
    expect(said.includes("password-in-the-clear")).toBe(isSaid);
  });
  const ENTRIES: Script = { entries: [{ dn: BASE, attributes: { objectClass: ["domain"] } }] };

  test("are none of a sign-in to this machine that finds its base", async () => {
    expect(await cautions(ENTRIES, { connection: { ...SIGN_IN, database: BASE } })).toEqual([]);
  });

  test("tell that the Base DN is not there or not readable", async () => {
    const connection = { ...SIGN_IN, database: BASE };
    expect(await cautions({}, { connection })).toEqual(["base-not-found"]);
    const empty: Script = { answers: ({ id, base }) => (base === BASE ? resultAnswer(id, 0x65) : "usual") };
    expect(await cautions(empty, { connection })).toEqual(["base-not-found"]);
  });

  test("tell of a reader without a name, and of a server without a context", async () => {
    expect(await cautions({ root: { ...ROOT, namingContexts: [] } }, { connection: ANONYMOUS })).toEqual([
      "no-naming-context",
      "anonymous",
    ]);
  });

  test.each([
    [{ value: "" }, ["known-as-nobody"]],
    [{}, ["known-as-nobody"]],
    [{ code: 2 }, []],
    [{ value: "dn: uid=reader" }, []],
  ])("tell of a sign-in the server knows as %j", async (ending, expected) => {
    const answers: Script["answers"] = ({ id, name }) => (name === "whoAmI" ? resultAnswer(id, 0x78, ending) : "usual");
    expect(await cautions({ answers }, { connection: SIGN_IN })).toEqual(expected);
  });

  test("tell of a server without pages, and of one that names no controls nothing", async () => {
    const without = { root: { ...ROOT, supportedControl: ["1.2.3"] } };
    expect(await cautions(without, { connection: SIGN_IN })).toEqual(["no-paging"]);
    expect(await cautions({ root: { ...ROOT, supportedControl: [] } }, { connection: SIGN_IN })).toEqual([]);
  });

  test("tell of figures that are hidden", async () => {
    expect(await cautions(hiding(OPENLDAP, 32), { connection: SIGN_IN })).toEqual(["figures-not-read"]);
    expect(await cautions(OPENLDAP, { connection: SIGN_IN })).toEqual([]);
  });
});
