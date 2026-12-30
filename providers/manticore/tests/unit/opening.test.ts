/** The version: what says that the address is a Manticore server and that it takes the sign-in; and the cautions. */
import { afterEach, describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import type { Client } from "../../src/client";
import { readVersion } from "../../src/opening";
import { replay, scripted, VERSIONS } from "../helpers/captures";
import { DENIED, errorAnswer, type FakeServer, fakeServer, table, VERSION, versionIs } from "../helpers/fake-server";
import { refusal, sessionOf } from "../helpers/runs";

test.each(VERSIONS)("%s says its version", async (version) => {
  expect(await readVersion(replay(version).send)).toBe(version);
});

test.each(["8.0.36", "PostgreSQL 18.1", "32.1 9d4cd4df2@26", "32.1.3", "", "x32.1.3 9d4cd4df2@2611"])(
  "a server that says %j is none of Manticore's",
  async (text) => {
    expect((await refusal(readVersion(scripted(() => table(["version()"], [[text]])).send))).message).toBe(
      "This address did not answer as Manticore does. Check Host and Port.",
    );
  },
);

test("a user without the right to read is told which one is missing, and a wrong password is one", async () => {
  expect(await refusal(readVersion(scripted(() => DENIED).send))).toMatchObject({
    kind: "permission",
    message: "This user is known, and has no right to read. The right it needs is given with GRANT.",
  });
  const wrong = scripted(() => errorAnswer("Access denied for user 'x'", 401));
  expect((await refusal(readVersion(wrong.send))).kind).toBe("authentication");
});

describe("a caution", () => {
  const closes: (() => unknown)[] = [];
  afterEach(async () => {
    await Promise.all(closes.splice(0).map((close) => close()));
  });
  const bounds = () => ({ signal: new AbortController().signal, timeoutMs: 5_000, most: "value" }) as const;
  const ids = async (client: Client, version: string, signsIn: boolean) =>
    (await checkCautions(client, { version, signsIn, bounds: bounds() })).map(({ id }) => id);
  async function serving(asksForSignIn: boolean): Promise<{ server: FakeServer; client: Client }> {
    const server = await fakeServer({
      [VERSION]: ({ headers }) =>
        asksForSignIn && headers.authorization === undefined
          ? errorAnswer("Authorization header field missed", 401)
          : versionIs("32.1.3"),
    });
    const { client } = sessionOf(server.port);
    closes.push(
      () => client.close(),
      () => server.close(),
    );
    return { server, client };
  }

  test("is given for a version outside of the tested ones", async () => {
    const { client } = await serving(true);
    for (const version of ["27.1.5", "28.0.0", "29.9.0", "32.1.3", "32.0.9", "32.1.0"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect([version, await ids(client, version, true)]).toEqual([version, []]);
    }
    for (const version of ["27.1.4", "26.9.9", "33.0.0", "100.1.1", "6.3.8"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect([version, await ids(client, version, true)]).toEqual([version, ["version-not-tested"]]);
    }
  });

  test("is given for a server that asks nobody, without a request where no sign-in was given", async () => {
    const { server, client } = await serving(false);
    expect(await ids(client, "32.1.3", false)).toEqual(["no-sign-in"]);
    expect(server.requests).toEqual([]);
    expect(await ids(client, "32.1.3", true)).toEqual(["sign-in-ignored"]);
    expect(server.requests.map(({ headers }) => headers.authorization)).toEqual([undefined]);
  });
});
