/** The source of an entry as LDIF: what is written in base64, what is cut, and that no closed value is in it. */
import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { readRoot } from "../../src/root";
import { createSchemaHolder } from "../../src/schema";
import { readSource } from "../../src/source";
import { BASE, type DirectoryEntry, resultAnswer, type Script } from "../helpers/ldap-server";
import { failure, readerOn } from "../helpers/line";
import { OBJECT_CLASSES, SUBSCHEMA } from "../helpers/schema";

const KEY = `${BASE}/uid=a`;
const DN = `uid=a,${BASE}`;

async function open(script: Script) {
  const { reader, server } = await readerOn(script);
  const schema = createSchemaHolder(await readRoot(reader));
  return { server, read: (path: readonly string[], kind = "entry") => readSource(reader, schema, path, kind) };
}

async function ldif(attributes: DirectoryEntry["attributes"]) {
  const { read } = await open({ entries: [{ dn: DN, attributes }] });
  const { parts } = await read([KEY]);
  return parts[0] as { readonly text: string; readonly truncated?: { readonly limit: number } };
}

describe("an entry", () => {
  test("is its name and its attributes in the order of their names", async () => {
    const { text } = await ldif({ uid: ["a"], cn: ["Ada", "Grace"], createTimestamp: ["20270101000000Z"] });
    expect(text).toBe(`dn: ${DN}\ncn: Ada\ncn: Grace\ncreateTimestamp: 20270101000000Z\nuid: a\n`);
  });

  test("is asked for with its operational attributes, and a referral as the entry it is", async () => {
    const { read, server } = await open({ entries: [{ dn: DN, attributes: {} }] });
    expect(await read([KEY])).toMatchObject({
      path: [KEY],
      kind: "entry",
      parts: [{ language: "plaintext", origin: "rendered" }],
    });
    expect(server.searches().at(-1)).toMatchObject({
      base: DN,
      scope: 0,
      attributes: ["*", "+"],
      showsReferrals: true,
    });
  });

  test.each([
    ["plain", "plain"],
    ["with: a colon", "with: a colon"],
    ["", ""],
    [" lead", undefined],
    [":colon", undefined],
    ["<angle", undefined],
    ["trail ", undefined],
    ["two\nlines", undefined],
    ["Lüdde", undefined],
    ["a\0b", undefined],
  ])("holds %j as it is, or in base64", async (value, plain) => {
    const { text } = await ldif({ cn: [value] });
    const line = plain === undefined ? `cn:: ${Buffer.from(value).toString("base64")}` : `cn: ${plain}`;
    expect(text).toBe(`dn: ${DN}\n${line}\n`);
  });

  // Security: a closed attribute and a hash are there by name alone.
  test("names what is withheld, and holds no value of it", async () => {
    const { text } = await ldif({ cn: ["a"], userPassword: ["a-word-nobody-sees"], note: ["{SSHA}c29tZQ=="] });
    expect(text).toBe(`dn: ${DN}\ncn: a\n# note: withheld, a password hash\n# userPassword: withheld\n`);
    // A scheme may carry its own parameters, and be a long one.
    const scheme = `{AES-${"TUhNR0NTcUdTSWIz".repeat(5)}}`;
    expect((await ldif({ note: [`${scheme}c29tZQ==`] })).text).toBe(`dn: ${DN}\n# note: withheld, a password hash\n`);
  });

  test("has 256 KiB of a value, and says how long it is", async () => {
    const { text } = await ldif({
      note: ["x".repeat(BOUNDS.sourceValueBytes + 1)],
      photo: ["y".repeat(BOUNDS.sourceValueBytes)],
    });
    const [, note, cut, photo] = text.split("\n");
    expect(note).toHaveLength(BOUNDS.sourceValueBytes + "note: ".length);
    expect(cut).toBe("# cut: the first 256 KiB of 262,145 bytes");
    expect(photo).toHaveLength(BOUNDS.sourceValueBytes + "photo: ".length);
  });

  test("is cut at the bound of a source, which its mark says", async () => {
    const { text, truncated } = await ldif({
      member: Array.from({ length: 20_000 }, (_, at) => `uid=p${at},ou=people,${BASE},${"x".repeat(40)}`),
    });
    expect(text).toHaveLength(1_000_000);
    expect(truncated?.limit).toBe(1_000_000);
  });

  test("that is not there is told as the server tells it", async () => {
    const { read } = await open({ answers: ({ id, base }) => (base === DN ? resultAnswer(id, 0x65) : "usual") });
    expect(await failure(read([KEY]))).toEqual({
      kind: "query",
      message: "The server answered without this entry: it is not there, or this sign-in may not read it.",
    });
    const gone = await open({});
    expect(await failure(gone.read([KEY]))).toEqual({
      kind: "query",
      message: `There is no entry ${DN}, or this sign-in may not see it.`,
    });
  });

  test.each([[[]], [[""]], [["no name"]], [[KEY, "b"]], [["/"]]])("is named by one key: %j", async (path) => {
    const { read, server } = await open({});
    const before = server.requests.length;
    expect(await failure(read(path))).toMatchObject({ kind: "refused-before-send" });
    expect(server.requests).toHaveLength(before);
  });
});

test("a class has its definition", async () => {
  const { read } = await open({ entries: [SUBSCHEMA] });
  expect(await read(["person"], "object_class")).toEqual({
    path: ["person"],
    kind: "object_class",
    parts: [
      {
        id: "definition",
        label: "Definition",
        language: "plaintext",
        form: "complete",
        origin: "stored",
        text: OBJECT_CLASSES[1] as string,
      },
    ],
  });
});
