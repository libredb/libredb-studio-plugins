/**
 * An object content call's bounds, and the host's reading of its request and its answer: `checkContentRequest` holds a
 * request to the session's object model and to its action's members, and `checkContentAnswer` reads an answer against
 * the form of its request's action, a range exactly as long as the request's length and the object's size make it, into
 * a copy of the host's own.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  CALL_REFUSAL_RULES,
  type CallRefusal,
  callRefusalSentence,
  checkContentAnswer,
  checkContentRequest,
  CONTENT_ACTIONS,
  CONTENT_CHUNK_MAX_BYTES,
  CONTENT_TEXT_MAX,
  type ContentReadRequest,
  type ContentRequest,
  type ContentStatRequest,
  SOURCE_CHARACTER_LIMIT,
} from "@libredb/provider-sdk/calls";
import { composeObjectModel, type ObjectKind } from "@libredb/provider-sdk/manifest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a draft each case bends into a form a check refuses.
type Json = Record<string, any>;

const marker = (): string => randomUUID();

const STAT: ContentStatRequest = { action: "stat", path: ["shelf", "box"], kind: "item" };

/** A read of `length` bytes from `offset` of an object of `size` bytes. */
const readOf = (size: number, offset: number, length: number): ContentReadRequest => ({
  action: "read",
  path: ["shelf", "box"],
  kind: "item",
  revision: "r1",
  size,
  offset,
  length,
});

/** `count` bytes, each its index modulo 251, so a range cut elsewhere differs. */
const bytesOf = (count: number): Uint8Array => Uint8Array.from({ length: count }, (_, index) => index % 251);

/** The refusals of `answer` to `request`, none where it is read. */
const refusalsOf = (request: ContentRequest, answer: unknown): readonly CallRefusal[] => {
  const check = checkContentAnswer(request, answer);
  return check.kind === "refused" ? check.refusals : [];
};

const unreadable = (pointer: string, name?: string): CallRefusal =>
  name === undefined
    ? { rule: "content-answer-unreadable", pointer }
    : { rule: "content-answer-unreadable", pointer, name };

const RANGE = (limit: number, size: number): CallRefusal => ({
  rule: "content-answer-unreadable",
  pointer: "/bytes",
  limit,
  size,
});

test("the content actions and bounds", () => {
  expect<readonly string[]>([...CONTENT_ACTIONS]).toEqual(["stat", "read"]);
  expect(Object.isFrozen(CONTENT_ACTIONS)).toBe(true);
  expect(CONTENT_CHUNK_MAX_BYTES).toBe(4_194_304);
  expect(CONTENT_TEXT_MAX).toEqual({ version: 1_024, revision: 2_048, fileName: 1_024, mediaType: 1_024 });
  expect(Object.isFrozen(CONTENT_TEXT_MAX)).toBe(true);
});

describe("checkContentRequest", () => {
  const kind = (id: string, more: Partial<ObjectKind> = {}): ObjectKind => ({
    id,
    role: "config",
    label: id,
    labelPlural: id,
    enumeratedBy: null,
    machineNames: null,
    ...more,
  });
  const model = composeObjectModel({
    containerLevels: [{ id: "schema", label: "Shelf", labelPlural: "Shelves" }],
    containerPathShapes: "exact",
    containerNameSpelling: null,
    objectKinds: [
      kind("item", { hasContent: true, hasContentVersions: true }),
      kind("plain", { hasContent: true }),
      kind("key", { hasContent: true, enumeratedBy: "key-browser" }),
      kind("note", { sourceLanguage: "plaintext" }),
    ],
    containersNameKinds: false,
    tablesAreDerivedGroupings: false,
    agentWalkScope: null,
    schemaDiffScope: null,
  });
  const NOT_STATED: CallRefusal = { rule: "request-content-not-stated", pointer: "/kind" };
  const member = (name: string): CallRefusal => ({
    rule: "request-content-value-refused",
    pointer: `/${name}`,
    name,
  });
  const check = (request: unknown) => checkContentRequest(model, request as ContentRequest);

  test("a stat and a read of a kind that states content are admitted, at every bound", () => {
    expect(check(STAT)).toEqual([]);
    expect(check({ ...STAT, version: "v".repeat(CONTENT_TEXT_MAX.version) })).toEqual([]);
    expect(check({ ...STAT, version: undefined })).toEqual([]);
    expect(check(readOf(1, 0, 1))).toEqual([]);
    // A range may ask past the object's end, which cuts the answer.
    expect(check(readOf(5, 4, CONTENT_CHUNK_MAX_BYTES))).toEqual([]);
    expect(check(readOf(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, 1))).toEqual([]);
    expect(check({ ...readOf(5, 0, 5), revision: "r".repeat(CONTENT_TEXT_MAX.revision) })).toEqual([]);
    // A kind the key browser enumerates is addressed by a path of any depth.
    expect(check({ ...STAT, kind: "key", path: ["a", "b", "c", "d"] })).toEqual([]);
  });

  test("a kind that states no content, an unstated kind and a path outside the model are refused", () => {
    for (const request of [STAT, readOf(5, 0, 5)]) {
      // Having source is not having content.
      expect(check({ ...request, kind: "note" })).toEqual([NOT_STATED]);
      for (const unstated of ["missing", "__proto__"]) {
        expect(check({ ...request, kind: unstated })).toEqual([{ rule: "request-kind-not-stated", pointer: "/kind" }]);
      }
      expect(check({ ...request, path: [] })).toEqual([
        { rule: "request-field-empty", pointer: "/path", name: "path" },
      ]);
      expect(check({ ...request, path: ["a", "b", "c"] })).toEqual([
        { rule: "request-path-not-admitted", pointer: "/path" },
      ]);
    }
    expect(callRefusalSentence(NOT_STATED)).toBe(
      'The request names at "/kind" an object kind whose content the engine\'s object model does not state, so the call was not made.',
    );
    expect(CALL_REFUSAL_RULES).toContain("request-content-not-stated");
  });

  test("a version for a kind that states no content versions is refused by name, and one of no value reads as absent", () => {
    const notStated: CallRefusal = {
      rule: "request-content-version-not-stated",
      pointer: "/version",
      name: "version",
    };
    const plain = { ...STAT, kind: "plain" };
    expect(check(plain)).toEqual([]);
    expect(check({ ...plain, version: undefined })).toEqual([]);
    expect(check({ ...readOf(5, 0, 5), kind: "plain" })).toEqual([]);
    // Whatever the version is, it is refused once: the kind takes none.
    for (const version of ["v1", "", 7, null]) expect(check({ ...plain, version })).toEqual([notStated]);
    let called = false;
    const accessor = Object.defineProperty({ ...plain }, "version", {
      get() {
        called = true;
      },
    });
    expect(check(accessor)).toEqual([notStated]);
    expect(called).toBe(false);
    // A kind with no content is refused for that alone.
    expect(check({ ...STAT, kind: "note", version: "v1" })).toEqual([NOT_STATED]);
    expect(CALL_REFUSAL_RULES).toContain("request-content-version-not-stated");
    expect(callRefusalSentence(notStated)).toBe(
      'The request carries the field "version" at "/version" for an object kind whose older versions the engine\'s object model does not state it reads, so the call was not made.',
    );
  });

  test("a version or a revision that is empty, over-long or no text is refused by name", () => {
    for (const version of ["", "v".repeat(CONTENT_TEXT_MAX.version + 1), 7, null]) {
      expect(check({ ...STAT, version })).toEqual([member("version")]);
    }
    for (const revision of ["", "r".repeat(CONTENT_TEXT_MAX.revision + 1), 7, null, undefined]) {
      expect(check({ ...readOf(5, 0, 5), revision })).toEqual([member("revision")]);
    }
    expect(callRefusalSentence(member("version"))).toBe(
      'The request carries the field "version" at "/version" that is missing or outside what an object content request takes there, so the call was not made.',
    );
  });

  test("a size, an offset or a length outside its bounds is refused by name, a length past the chunk limit among them", () => {
    const refusedNumbers = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, "1", null];
    for (const value of refusedNumbers) {
      expect(check({ ...readOf(5, 0, 5), size: value })).toEqual([member("size")]);
      expect(check({ ...readOf(5, 0, 5), offset: value })).toEqual([member("offset")]);
      expect(check({ ...readOf(5, 0, 5), length: value })).toEqual([member("length")]);
    }
    expect(check(readOf(5, 0, 0))).toEqual([member("length")]);
    expect(check(readOf(5, 0, CONTENT_CHUNK_MAX_BYTES + 1))).toEqual([member("length")]);
    expect(check({ action: "read", path: ["shelf", "box"], kind: "item" })).toEqual([
      member("revision"),
      member("size"),
      member("offset"),
      member("length"),
    ]);
  });

  test("a range that starts at or past the object's end is refused, so an empty object is never read", () => {
    expect(check(readOf(0, 0, 1))).toEqual([member("offset")]);
    expect(check(readOf(5, 5, 1))).toEqual([member("offset")]);
    expect(check(readOf(5, 6, 1))).toEqual([member("offset")]);
  });

  test("an action outside the vocabulary is refused, and nothing it carries is read", () => {
    for (const action of ["write", "__proto__", undefined, 1]) {
      expect(check({ ...readOf(0, 9, 0), action })).toEqual([member("action")]);
    }
  });

  test("an accessor is refused without being called, a member whose reading throws is refused, and no refusal carries a value", () => {
    let called = false;
    const accessor = Object.defineProperty({ ...readOf(5, 0, 5) }, "length", {
      get() {
        called = true;
        return 5;
      },
    });
    expect(check(accessor)).toEqual([member("length")]);
    expect(called).toBe(false);
    const throwing = new Proxy(readOf(5, 0, 5), {
      getOwnPropertyDescriptor(target, key) {
        if (key === "size") throw new Error("trap");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(check(throwing)).toEqual([member("size")]);
    const secret = marker();
    const refusals = check({ ...readOf(5, 0, 5), kind: secret, revision: secret.repeat(99), size: secret });
    expect(refusals).toHaveLength(3);
    expect(JSON.stringify(refusals) + refusals.map(callRefusalSentence).join(" ")).not.toContain(secret);
  });
});

describe("checkContentAnswer to a stat", () => {
  const stated = (): Json => ({ size: 5, revision: marker(), fileName: "box.bin", mediaType: "application/zip" });

  test("a well-formed answer is read into a frozen copy a later change of the answer does not reach", () => {
    const answer = stated();
    const before = { ...answer };
    const check = checkContentAnswer(STAT, answer);
    expect(check).toEqual({ kind: "read", answer: before as never });
    expect(check.kind === "read" && Object.isFrozen(check.answer)).toBe(true);
    answer.size = 6;
    expect(check).toEqual({ kind: "read", answer: before as never });
  });

  test("an empty object, a type the engine does not know and each text at its bound are read", () => {
    expect(refusalsOf(STAT, { ...stated(), size: 0, mediaType: null })).toEqual([]);
    expect(refusalsOf(STAT, { ...stated(), size: Number.MAX_SAFE_INTEGER })).toEqual([]);
    for (const key of ["revision", "fileName", "mediaType"] as const) {
      expect(refusalsOf(STAT, { ...stated(), [key]: "x".repeat(CONTENT_TEXT_MAX[key]) })).toEqual([]);
    }
    // The name's characters are the host's to clean.
    expect(refusalsOf(STAT, { ...stated(), fileName: '../a"b\r\n\u202e' })).toEqual([]);
  });

  test("a member that is missing, outside its bounds or not of its type is refused at its pointer, and an unknown key by name", () => {
    for (const key of ["size", "revision", "fileName", "mediaType"]) {
      const answer = stated();
      delete answer[key];
      expect(refusalsOf(STAT, answer)).toEqual([unreadable(`/${key}`)]);
      expect(refusalsOf(STAT, { ...stated(), [key]: undefined })).toEqual([unreadable(`/${key}`)]);
    }
    for (const size of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, "5", BigInt(5), null]) {
      expect(refusalsOf(STAT, { ...stated(), size })).toEqual([unreadable("/size")]);
    }
    for (const key of ["revision", "fileName", "mediaType"] as const) {
      for (const value of ["", "x".repeat(CONTENT_TEXT_MAX[key] + 1), 7]) {
        expect(refusalsOf(STAT, { ...stated(), [key]: value })).toEqual([unreadable(`/${key}`)]);
      }
    }
    expect(refusalsOf(STAT, { ...stated(), revision: null })).toEqual([unreadable("/revision")]);
    expect(refusalsOf(STAT, { ...stated(), etag: "e" })).toEqual([unreadable("/etag", "etag")]);
    for (const answer of [undefined, null, "text", [], bytesOf(3)]) {
      expect(refusalsOf(STAT, answer)).toEqual([unreadable("")]);
    }
  });

  test("an unavailable answer is the sentence of a source part, read into a frozen copy", () => {
    const answer = { unavailable: marker() };
    const check = checkContentAnswer(STAT, answer);
    expect(check).toEqual({ kind: "read", answer: { ...answer } });
    expect(check.kind === "read" && Object.isFrozen(check.answer) && check.answer !== answer).toBe(true);
    expect(refusalsOf(STAT, { unavailable: "x".repeat(SOURCE_CHARACTER_LIMIT) })).toEqual([]);
    for (const unavailable of ["", " \n", "x".repeat(SOURCE_CHARACTER_LIMIT + 1), 7, null, true]) {
      expect(refusalsOf(STAT, { unavailable })).toEqual([unreadable("/unavailable")]);
    }
  });

  test("an unavailable answer with a member of the other form or an extra one is refused, and one answered to a read", () => {
    expect(refusalsOf(STAT, { ...stated(), unavailable: marker() })).toEqual([
      unreadable("/size", "size"),
      unreadable("/revision", "revision"),
      unreadable("/fileName", "fileName"),
      unreadable("/mediaType", "mediaType"),
    ]);
    expect(refusalsOf(STAT, { unavailable: marker(), reason: "r" })).toEqual([unreadable("/reason", "reason")]);
    expect(refusalsOf(STAT, { changed: true })).toContainEqual(unreadable("/changed", "changed"));
    expect(refusalsOf(readOf(5, 0, 5), { unavailable: marker() })).toEqual([
      unreadable("/unavailable", "unavailable"),
      unreadable("/bytes"),
    ]);
  });

  test("a range answered to a stat is refused, and a stat answered to a read", () => {
    expect(refusalsOf(STAT, { bytes: bytesOf(5) })).toEqual([
      unreadable("/bytes", "bytes"),
      unreadable("/size"),
      unreadable("/revision"),
      unreadable("/fileName"),
      unreadable("/mediaType"),
    ]);
    expect(refusalsOf(readOf(5, 0, 5), stated())).toEqual([
      unreadable("/size", "size"),
      unreadable("/revision", "revision"),
      unreadable("/fileName", "fileName"),
      unreadable("/mediaType", "mediaType"),
      unreadable("/bytes"),
    ]);
  });
});

describe("checkContentAnswer to a read", () => {
  /** The bytes the check read, or its refusals. */
  const readBytes = (request: ContentReadRequest, bytes: unknown) => {
    const check = checkContentAnswer(request, { bytes });
    if (check.kind === "refused") return check.refusals;
    return "bytes" in check.answer ? check.answer.bytes : check.answer;
  };

  test("a range holds exactly the bytes asked for, cut only by the object's end", () => {
    expect(readBytes(readOf(10, 0, 4), bytesOf(4))).toEqual(bytesOf(4));
    expect(readBytes(readOf(10, 6, 4), bytesOf(4))).toEqual(bytesOf(4));
    expect(readBytes(readOf(10, 8, 4), bytesOf(2))).toEqual(bytesOf(2));
    const whole = bytesOf(CONTENT_CHUNK_MAX_BYTES);
    const read = readBytes(readOf(CONTENT_CHUNK_MAX_BYTES + 1, 0, CONTENT_CHUNK_MAX_BYTES), whole) as Uint8Array;
    expect(Buffer.compare(read, whole)).toBe(0);
  });

  test("a range too long or too short is refused with both counts", () => {
    expect(readBytes(readOf(10, 0, 4), bytesOf(5))).toEqual([RANGE(4, 5)]);
    expect(readBytes(readOf(10, 0, 4), bytesOf(3))).toEqual([RANGE(4, 3)]);
    expect(readBytes(readOf(10, 0, 4), bytesOf(0))).toEqual([RANGE(4, 0)]);
    // At the object's end the cut length is the one it holds, and the asked length is too long there.
    expect(readBytes(readOf(10, 8, 4), bytesOf(1))).toEqual([RANGE(2, 1)]);
    expect(readBytes(readOf(10, 8, 4), bytesOf(4))).toEqual([RANGE(2, 4)]);
    expect(callRefusalSentence(RANGE(4, 3))).toBe(
      'The object content answer holds 3 bytes at "/bytes", where the request\'s range of the object is 4 bytes, so Studio did not read it.',
    );
    expect(callRefusalSentence(unreadable("/bytes"))).toBe(
      'The object content answer value at "/bytes" is missing, an accessor, or not what the provider contract allows there for the request, so Studio did not read it.',
    );
    expect(callRefusalSentence(unreadable("/etag", "etag"))).toBe(
      'The object content answer has the key "etag" at "/etag", which the provider contract does not define there, so Studio did not read it.',
    );
  });

  test("a changed answer is read alone and as true only", () => {
    const answer = { changed: true };
    const check = checkContentAnswer(readOf(10, 0, 4), answer);
    expect(check).toEqual({ kind: "read", answer: { changed: true } });
    expect(check.kind === "read" && Object.isFrozen(check.answer) && (check.answer as unknown) !== answer).toBe(true);
    for (const changed of [false, "true", 1, null]) {
      expect(refusalsOf(readOf(10, 0, 4), { changed })).toEqual([unreadable("/changed")]);
    }
    expect(refusalsOf(readOf(10, 0, 4), { changed: true, bytes: bytesOf(4) })).toEqual([unreadable("/bytes", "bytes")]);
    expect(refusalsOf(readOf(10, 0, 4), { changed: true, revision: "r2" })).toEqual([
      unreadable("/revision", "revision"),
    ]);
    // A range no request may ask for has no answer of either form.
    expect(refusalsOf(readOf(0, 0, 1), { changed: true })).toEqual([unreadable("/changed")]);
  });

  test("a shared buffer that grows between the length read and the copy is refused with the copy's count", () => {
    const shared = new SharedArrayBuffer(4, { maxByteLength: 8 });
    const tracking = new Uint8Array(shared);
    const NativeBytes = globalThis.Uint8Array;
    // Another thread's growth, made to land exactly before the copy.
    globalThis.Uint8Array = new Proxy(NativeBytes, {
      construct(target, args) {
        shared.grow(5);
        return Reflect.construct(target, args);
      },
    });
    let read: unknown;
    try {
      read = readBytes(readOf(10, 0, 4), tracking);
    } finally {
      globalThis.Uint8Array = NativeBytes;
    }
    expect(shared.byteLength).toBe(5);
    expect(read).toEqual([RANGE(4, 5)]);
  });

  test("an answer to a range no request may ask for is refused, a length past the chunk limit among them", () => {
    const past = CONTENT_CHUNK_MAX_BYTES + 1;
    expect(readBytes(readOf(past, 0, past), bytesOf(past))).toEqual([unreadable("/bytes")]);
    expect(readBytes(readOf(0, 0, 1), bytesOf(0))).toEqual([unreadable("/bytes")]);
    expect(readBytes(readOf(5, 9, 1), bytesOf(1))).toEqual([unreadable("/bytes")]);
  });

  test("a value that is not bytes is refused, whatever it claims to be", () => {
    const claiming = Object.create(Uint8Array.prototype) as Uint8Array;
    const values: unknown[] = [
      undefined,
      null,
      "abcd",
      [1, 2, 3, 4],
      { length: 4 },
      new ArrayBuffer(4),
      new DataView(new ArrayBuffer(4)),
      new Uint8ClampedArray(4),
      new Int8Array(4),
      new Uint16Array(4),
      claiming,
      new Proxy(bytesOf(4), {}),
    ];
    for (const value of values) expect(readBytes(readOf(10, 0, 4), value)).toEqual([unreadable("/bytes")]);
  });

  test("a Buffer and a view into a larger buffer are read as plain bytes over their own memory", () => {
    const large = bytesOf(1_000);
    for (const bytes of [Buffer.from(bytesOf(4)), Buffer.from(large.buffer, 100, 4), large.subarray(100, 104)]) {
      const expected = Uint8Array.from(bytes);
      const read = readBytes(readOf(10, 0, 4), bytes) as Uint8Array;
      expect(Object.getPrototypeOf(read)).toBe(Uint8Array.prototype);
      expect(read.buffer.byteLength).toBe(4);
      expect(read).toEqual(expected);
    }
  });

  test("the bytes read are the host's own copy, which the package's later writes do not reach", () => {
    const memory = bytesOf(4);
    const answer = { bytes: memory };
    const check = checkContentAnswer(readOf(10, 0, 4), answer);
    memory.fill(255);
    answer.bytes = new Uint8Array(1);
    expect(check).toEqual({ kind: "read", answer: { bytes: bytesOf(4) } });
    expect(check.kind === "read" && Object.isFrozen(check.answer)).toBe(true);
  });

  test("a detached buffer reads as no bytes, and a resizable one as the bytes it holds when read", () => {
    const detached = bytesOf(4);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(readBytes(readOf(10, 0, 4), detached)).toEqual([RANGE(4, 0)]);

    const buffer = new ArrayBuffer(4, { maxByteLength: 8 });
    const tracking = new Uint8Array(buffer);
    tracking.set(bytesOf(4));
    const read = readBytes(readOf(10, 0, 4), tracking) as Uint8Array;
    buffer.resize(2);
    expect(read).toEqual(bytesOf(4));
    expect((read.buffer as ArrayBuffer).resizable).toBe(false);
    expect(readBytes(readOf(10, 0, 4), tracking)).toEqual([RANGE(4, 2)]);
  });

  test("an own length that lies is not read, and a getter is refused without being called", () => {
    const lying = Object.defineProperty(bytesOf(3), "length", { value: 4 });
    expect(readBytes(readOf(10, 0, 4), lying)).toEqual([RANGE(4, 3)]);
    let called = false;
    const accessor = Object.defineProperty({}, "bytes", {
      enumerable: true,
      get() {
        called = true;
        return bytesOf(4);
      },
    });
    expect(refusalsOf(readOf(10, 0, 4), accessor)).toEqual([unreadable("/bytes")]);
    expect(called).toBe(false);
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(refusalsOf(readOf(10, 0, 4), proxy)).toEqual([unreadable("")]);
  });
});
