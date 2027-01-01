/** The lists, the messages and the error document of the blob and the queue service, as the emulator writes them. */
import { describe, expect, test } from "bun:test";
import type { XmlElement } from "@libredb/provider-sdk/xml";
import { metadataOf, nameOf, readErrorDocument, readList, readMessages, textOf } from "../../src/xml";
import { bodyOf, type CaptureName, CAPTURES } from "../helpers/captures";

const named = (element: XmlElement): string => `${element.name} ${nameOf(element, "blob")}`;
const CONTAINERS = { service: "blob", list: "Containers", items: ["Container"], read: named } as const;
const BLOBS = { service: "blob", list: "Blobs", items: ["Blob", "BlobPrefix"], read: named } as const;
const QUEUES = { service: "queue", list: "Queues", items: ["Queue"], read: named } as const;
const bytes = (name: CaptureName) => bodyOf(CAPTURES[name]);
const list = (inner: string) => Buffer.from(`<?xml version="1.0"?><EnumerationResults>${inner}</EnumerationResults>`);
const NONE = "The server's answer is not one of Azure's blob service. Check Host and Port.";

describe("a list", () => {
  test("of the emulator is read with the place it goes on from", () => {
    const { items, next } = readList(bytes("containers, a page"), CONTAINERS);
    expect(items).toEqual(["Container $root", "Container $web"]);
    expect(next).toBe("$web");
    expect(readList(bytes("containers"), CONTAINERS).next).toBeUndefined();
    expect(readList(bytes("blobs, a level"), BLOBS).items.slice(0, 2)).toEqual(["BlobPrefix a/", "Blob big.bin"]);
    expect(readList(bytes("queues"), QUEUES).items).toEqual(["Queue empty-queue", "Queue jobs", "Queue poison"]);
  });

  test("without an item is an empty one", () => {
    expect(readList(bytes("blobs, none"), BLOBS)).toEqual({ items: [], next: undefined });
    expect(readList(list("<Blobs/><NextMarker>x</NextMarker>"), BLOBS)).toEqual({ items: [], next: "x" });
  });

  test("of another service is none of this one", () => {
    expect(() => readList(bytes("queues"), CONTAINERS)).toThrow(NONE);
    expect(() => readList(bytes("containers"), BLOBS)).toThrow(NONE);
  });

  test.each([
    ["no XML", "{}"],
    ["nothing", ""],
    ["half a document", "<EnumerationResults><Blobs>"],
    ["another root", "<Other><Blobs/></Other>"],
    ["a document type", '<!DOCTYPE x [<!ENTITY a "b">]><EnumerationResults><Blobs/></EnumerationResults>'],
    ["a name that is missing", "<EnumerationResults><Blobs><Blob/></Blobs></EnumerationResults>"],
    ["a name that is empty", "<EnumerationResults><Blobs><Blob><Name/></Blob></Blobs></EnumerationResults>"],
  ])("with %s is none of a service", (_what, text) => {
    expect(() => readList(Buffer.from(text), BLOBS)).toThrow(NONE);
  });

  test("with more parts than one request may take says what makes it smaller", () => {
    expect(() => readList(list(`<Blobs>${"<x/>".repeat(120_000)}</Blobs>`), BLOBS)).toThrow(
      "The answer holds more than 120,000 parts, the most one request may take. Set a smaller limit.",
    );
  });

  test("with a sign XML does not have is not read in part", () => {
    expect(() => readList(list("<Blobs><Blob><Name>a&#1;b</Name></Blob></Blobs>"), BLOBS)).toThrow(
      "The answer holds a sign that XML does not allow, so it cannot be read.",
    );
  });
});

describe("a name", () => {
  const read = (inner: string) => readList(list(`<Blobs><Blob>${inner}</Blob></Blobs>`), BLOBS).items;

  test("is decoded where the service says it encoded it, and nowhere else", () => {
    expect(read("<Name>percent%41</Name>")).toEqual(["Blob percent%41"]);
    expect(read('<Name Encoded="true">percent%2541%EF%BF%BE</Name>')).toEqual(["Blob percent%41\uFFFE"]);
    expect(read('<Name Encoded="false">a%20b</Name>')).toEqual(["Blob a%20b"]);
    expect(() => read('<Name Encoded="true">a%2</Name>')).toThrow(NONE);
  });

  test("keeps its white space", () => {
    expect(read("<Name> a  b </Name>")).toEqual(["Blob  a  b "]);
  });
});

test("metadata is each name with its value, both where a name comes twice, and none where there is none", () => {
  const read = (inner: string) =>
    readList(list(`<Blobs><Blob><Name>a</Name>${inner}</Blob></Blobs>`), { ...BLOBS, read: metadataOf }).items;
  expect(read("<Metadata><b>1</b><a/><b>2</b></Metadata>")).toEqual([{ b: "1, 2", a: "" }]);
  expect(read("<Metadata/>")).toEqual([undefined]);
  expect(read("")).toEqual([undefined]);
  const [own] = read("<Metadata><__proto__>x</__proto__><constructor>y</constructor></Metadata>");
  expect(Object.entries(own as object)).toEqual([
    ["__proto__", "x"],
    ["constructor", "y"],
  ]);
});

describe("messages", () => {
  const text = (element: XmlElement) => textOf(element, "MessageText");
  test("of the emulator are read in their order, an empty one included", () => {
    const messages = readMessages(bytes("peek"), text);
    expect(messages).toHaveLength(7);
    expect([messages[0], messages[5], messages[6]]).toEqual(["plain text <b> & ü", "line\none", undefined]);
    expect(readMessages(bytes("peek, none"), text)).toEqual([]);
  });

  test("are none of another document", () => {
    expect(() => readMessages(bytes("queues"), text)).toThrow(
      "The server's answer is not one of Azure's queue service. Check Host and Port.",
    );
  });
});

test("an error document is its code and its message, and any other document is none", () => {
  expect(readErrorDocument(bytes("no container"))).toMatchObject({ code: "ContainerNotFound" });
  expect(readErrorDocument(Buffer.from("<Error><Code>Odd</Code></Error>"))).toEqual({ code: "Odd", message: "" });
  for (const other of ["<Error/>", "<html/>", "{}", ""]) expect(readErrorDocument(Buffer.from(other))).toBeUndefined();
});
