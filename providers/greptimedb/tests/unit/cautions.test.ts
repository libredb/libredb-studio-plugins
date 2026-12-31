/** What Test Connection says of a connection that works, and the one statement it may ask for that. */
import { expect, test } from "bun:test";
import { checkCautions, type CheckedSession } from "../../src/cautions";
import { GreptimedbError } from "../../src/errors";
import { refusalOf } from "../../src/refusals";
import { captured, VERSIONS } from "../helpers/captures";
import { affected, scripted } from "../helpers/fake-server";

const WRITERS_ONLY = "SET time_zone = 'UTC'";
const may = () => ({ body: affected(0).body });

async function found(session: Partial<CheckedSession>, answer: () => { readonly body: unknown } | Error = may) {
  const { send, asked } = scripted(answer);
  const cautions = await checkCautions(send, { version: "1.3.3", readOnly: false, isSignedIn: true, ...session });
  return { ids: cautions.map(({ id }) => id), texts: cautions.map(({ text }) => text), asked };
}

test("a signed-in connection that may write has none, and is asked nothing", async () => {
  expect(await found({})).toEqual({ ids: [], texts: [], asked: [] });
});

test.each([
  ["1.3.0", true],
  ["1.3.2", true],
  ["1.3.3", true],
  ["1.2.9", false],
  ["1.3.4", false],
  ["1.10.0", false],
  ["0.9.5", false],
  ["2.0.0", false],
  ["1.3.3-beta.1", false],
  ["of an unknown version", false],
])("version %s is %s to be one of those tested", async (version, isTested) => {
  const { ids, texts } = await found({ version });
  expect(ids).toEqual(isTested ? [] : ["version-not-tested"]);
  if (!isTested) {
    expect(texts).toEqual([`This server is GreptimeDB ${version}. The provider has been tested with 1.3.0 and 1.3.3.`]);
  }
});

test("a server without a sign-in is open to everyone, whoever may write", async () => {
  const { ids, asked } = await found({ isSignedIn: false, readOnly: true });
  expect(ids).toEqual(["no-sign-in"]);
  expect(asked).toEqual([]);
});

test.each(VERSIONS)("a read-only connection on GreptimeDB %s is told whether its user may write", async (version) => {
  const session = { version, readOnly: true };
  const writer = await found(session, () => ({ body: JSON.parse(captured(version, WRITERS_ONLY).text) }));
  expect(writer.ids).toEqual(["user-may-write"]);
  expect(writer.asked).toEqual([WRITERS_ONLY]);
  const { status, text } = captured(version, WRITERS_ONLY, "reader");
  const refused = refusalOf({ status, body: JSON.parse(text) }, ["x"]);
  expect((await found(session, () => refused)).ids).toEqual([]);
});

test("a failure that says nothing of the user is not taken for a right", async () => {
  const lost = new GreptimedbError("connection", "Gone.");
  await expect(found({ readOnly: true }, () => lost)).rejects.toBe(lost);
});
