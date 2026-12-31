/** What an open asks, and what it makes of the answer. */
import { expect, test } from "bun:test";
import { readVersion, VERSION_QUERY } from "../../src/opening";
import { refusalOf } from "../../src/refusals";
import { affected, records, scripted } from "../helpers/fake-server";

const version = (value: unknown) =>
  scripted(() => ({ body: records(["version String", "signed_in String"], [[value, "u"]]) }));

test("the version is the server's, in the form it writes one", async () => {
  for (const each of ["1.3.3", "1.4.0-beta.2", "0.9"]) {
    const { send, asked } = version(each);
    // oxlint-disable-next-line no-await-in-loop -- one open after the other.
    expect([await readVersion(send), asked]).toEqual([each, [VERSION_QUERY]]);
  }
  expect(await readVersion(version("<b>1</b>").send)).toBe("of an unknown version");
});

test("an answer of another form is no GreptimeDB", async () => {
  await expect(readVersion(version(null).send)).rejects.toMatchObject({ kind: "connection" });
  await expect(readVersion(scripted(() => affected(0) as { body: unknown }).send)).rejects.toMatchObject({
    kind: "connection",
  });
  const none = scripted(() => ({ body: records(["version String"]) }));
  await expect(readVersion(none.send)).rejects.toMatchObject({ kind: "connection" });
});

test("a database that is not there is a fault of the connection, and another refusal is what it is", async () => {
  const refusing = (code: number) => scripted(() => refusalOf({ status: 400, body: { code, error: "no" } }, [])).send;
  await expect(readVersion(refusing(4004))).rejects.toMatchObject({
    kind: "config",
    message:
      "The server has no database of this name. A name with a hyphen is written with its catalog, greptime-my-db.",
  });
  await expect(readVersion(refusing(3000))).rejects.toMatchObject({ kind: "query", message: "no." });
});
