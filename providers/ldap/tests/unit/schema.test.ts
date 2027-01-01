import { describe, expect, test } from "bun:test";
import { countObjects, definitionOf, describeObject, describeObjects, listObjects } from "../../src/objects";
import { readRoot } from "../../src/root";
import { createSchemaHolder } from "../../src/schema";
import { type DirectoryEntry, ROOT, resultAnswer, type Script } from "../helpers/ldap-server";
import { failure, readerOn, timeOf } from "../helpers/line";
import { ATTRIBUTE_TYPES, SUBSCHEMA } from "../helpers/schema";

async function open(script: Script = { entries: [SUBSCHEMA] }, keptMs?: number) {
  const { server, client, reader } = await readerOn(script);
  const root = await readRoot(reader);
  const holder = createSchemaHolder(root, keptMs);
  return { server, client, reader, holder, asked: () => server.searches().length - 1 };
}
const schemaOf = (attributes: DirectoryEntry["attributes"]): Script => ({
  entries: [{ dn: "cn=Subschema", attributes: { objectClass: ["subschema"], ...attributes } }],
});

describe("the tree", () => {
  test("lists the classes and the attributes by name, and counts them, with one search", async () => {
    const { holder, reader, asked, server } = await open();
    const names = async (kind: string) => (await listObjects(holder, reader, kind)).map(({ name }) => name);
    const [classes, attributes, counts] = await Promise.all([
      names("object_class"),
      names("attribute_type"),
      countObjects(holder, reader),
    ]);
    expect(classes).toEqual(["orphan", "person", "photographed", "roundOne", "roundTwo", "top"]);
    expect(attributes).toEqual([
      "cn",
      "description",
      "jpegPhoto",
      "member",
      "name",
      "objectClass",
      "sn",
      "uidNumber",
      "userPassword",
    ]);
    expect(counts).toEqual({ object_class: { count: 6 }, attribute_type: { count: 9 } });
    expect(asked()).toBe(1);
    expect(server.searches()[1]).toMatchObject({
      base: "cn=Subschema",
      scope: 0,
      attributes: ["objectClasses", "attributeTypes"],
    });
  });

  test("describes a class with its own attributes and those of the classes above it", async () => {
    const { holder, reader } = await open();
    const { columns, path } = await describeObject(holder, reader, "object_class", ["photographed"]);
    expect(path).toEqual(["photographed"]);
    expect(columns.map(({ name, type, nullable }) => [name, type, nullable])).toEqual([
      ["dn", "text", false],
      ["description", "json", false],
      ["sn", "json", false],
      ["cn", "json", false],
      ["objectClass", "json", false],
      ["jpegPhoto", "binary", true],
      ["uidNumber", "text", true],
      // Security: a closed attribute is there by name, and its type says that no value of it is shown.
      ["userPassword", "withheld", true],
    ]);
  });

  test.each([
    ["roundOne", ["dn", "member", "sn"]],
    ["orphan", ["dn", "member"]],
  ])("ends where the classes above %s make a ring or are not there", async (name, columns) => {
    const { holder, reader } = await open();
    const detail = await describeObject(holder, reader, "object_class", [name]);
    expect(detail.columns.map((column) => column.name)).toEqual(columns);
  });

  test("shows the definition as the server wrote it", async () => {
    const { holder, reader } = await open();
    for (const name of ["cn", "commonName", "CN"]) {
      // oxlint-disable-next-line no-await-in-loop -- the schema is read once.
      expect(await definitionOf(holder, reader, "attribute_type", [name])).toBe(ATTRIBUTE_TYPES[2] as string);
    }
  });

  test("describes many at once, and says where it stopped", async () => {
    const { holder, reader } = await open();
    const all = await describeObjects(holder, reader, "object_class");
    expect(all.details).toHaveLength(6);
    expect(all.truncated).toBeUndefined();
    const some = await describeObjects(holder, reader, "object_class", 2);
    expect(some.details.map(({ path }) => path[0])).toEqual(["orphan", "person"]);
    expect(some.truncated).toEqual({ limit: 2, reason: "The first 2 by name are described." });
  });

  test("refuses a kind, a path and a name there is not", async () => {
    const { holder, reader } = await open();
    expect(await failure(listObjects(holder, reader, "table"))).toMatchObject({ kind: "refused-before-send" });
    for (const path of [[], [""], ["a", "b"]]) {
      // oxlint-disable-next-line no-await-in-loop -- each asks for nothing.
      expect(await failure(describeObject(holder, reader, "object_class", path))).toMatchObject({
        kind: "refused-before-send",
      });
    }
    expect(await failure(describeObject(holder, reader, "object_class", ["nobody"]))).toEqual({
      kind: "query",
      message: "The schema has no definition of this name any more.",
    });
  });
});

describe("a schema of another server", () => {
  test("keeps a definition that does not read, by its first word, and one without a name by its number", async () => {
    const { holder, reader } = await open(
      schemaOf({
        objectClasses: [
          "( 1.2.3 NAME 'broken",
          "( 1.2.4 STRUCTURAL )",
          "( 1.2.5 NAME 'same' )",
          "( 1.2.6 NAME 'SAME' )",
        ],
      }),
    );
    const names = (await listObjects(holder, reader, "object_class")).map(({ name }) => name);
    expect(names).toEqual(["1.2.3", "1.2.4", "1.2.6", "same"]);
    expect(await definitionOf(holder, reader, "object_class", ["1.2.3"])).toBe("( 1.2.3 NAME 'broken");
  });

  test("that is not named or not readable leaves the tree without a count, and says why", async () => {
    const unnamed = await open({ root: { ...ROOT, subschemaSubentry: [] } });
    expect(await countObjects(unnamed.holder, unnamed.reader)).toEqual({
      object_class: { unavailable: "The server names no schema." },
      attribute_type: { unavailable: "The server names no schema." },
    });
    for (const script of [
      {},
      schemaOf({}),
      { answers: ({ id, base }) => (base === "" ? "usual" : resultAnswer(id, 0x65, { code: 50 })) } satisfies Script,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each has a server of its own.
      const { holder, reader } = await open(script);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await countObjects(holder, reader)).toMatchObject({
        object_class: { unavailable: "This sign-in may not read the schema." },
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await failure(listObjects(holder, reader, "object_class"))).toEqual({
        kind: "query",
        message: "This sign-in may not read the schema.",
      });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await holder.known(reader)).toBeUndefined();
    }
  });

  test("whose connection breaks is a failure and no missing right", async () => {
    const { holder, reader } = await open({ answers: ({ base }) => (base === "" ? "usual" : "close") });
    expect(await failure(countObjects(holder, reader))).toMatchObject({ kind: "connection" });
    expect(await holder.known(reader)).toBeUndefined();
  });
});

describe("what a filter asks for", () => {
  test("is known by each name of an attribute and by its rules, also of the one above it", async () => {
    const { holder, reader } = await open();
    const schema = await holder.known(reader);
    expect(["cn", "commonName", "CN", "nobody"].map((name) => schema?.hasAttribute(name))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(["cn", "member", "uidNumber"].map((name) => schema?.takesParts(name))).toEqual([true, false, false]);
  });

  test("is not judged where the server states no rules", async () => {
    const { holder, reader } = await open(schemaOf({ attributeTypes: ["( 1.2 NAME 'cn' SYNTAX '1.2.3' )"] }));
    expect((await holder.known(reader))?.takesParts("cn")).toBeTrue();
  });
});

test("the schema is kept for its time, and read again behind it", async () => {
  const { holder, client, reader, asked } = await open(undefined, 30);
  await holder.read(reader);
  await holder.read(client.reader(timeOf()));
  expect(asked()).toBe(1);
  await Bun.sleep(40);
  await holder.read(reader);
  expect(asked()).toBe(2);
});
