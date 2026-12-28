/**
 * An object upload call's bounds, and the host's reading of its request and its answer: `checkUploadRequest` holds a
 * request to the session's object model, to the kind's largest file and to its action's members, and
 * `checkUploadAnswer` reads an answer against the form of its request's action into a frozen copy of the host's own, an
 * upload that is done stating exactly the bytes its request put.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type CallRefusal,
  CALL_REFUSAL_RULES,
  callRefusalSentence,
  checkUploadAnswer,
  checkUploadRequest,
  UPLOAD_ACTIONS,
  UPLOAD_NOTICES_MAX,
  UPLOAD_PART_BYTES,
  UPLOAD_PARTS_MAX,
  UPLOAD_TEXT_MAX,
  type UploadAbortRequest,
  type UploadBeginRequest,
  type UploadExpected,
  type UploadFinishRequest,
  type UploadLookRequest,
  type UploadPartRequest,
  type UploadRequest,
  type UploadWholeRequest,
  uploadPartBytes,
} from "@libredb/provider-sdk/calls";
import { composeObjectModel, type ObjectKind } from "@libredb/provider-sdk/manifest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a draft each case bends into a form a check refuses.
type Json = Record<string, any>;

const marker = (): string => randomUUID();

const TARGET = { path: ["shelf", "box"], kind: "item" } as const;
const ABSENT: UploadExpected = { state: "absent" };
/** The largest file of the kind `item`: two full parts and three bytes. */
const ITEM_MAX = 2 * UPLOAD_PART_BYTES + 3;
/** The largest file of the kind `small`, which one part holds. */
const SMALL_MAX = 1_000;

const LOOK: UploadLookRequest = { action: "look", ...TARGET };
const whole = (bytes: unknown = new Uint8Array(4)): UploadWholeRequest => ({
  action: "whole",
  ...TARGET,
  expected: ABSENT,
  mediaType: null,
  bytes: bytes as Uint8Array,
});
const begin = (size: number): UploadBeginRequest => ({
  action: "begin",
  ...TARGET,
  expected: ABSENT,
  mediaType: "text/plain",
  size,
});
const part = (number: number, count: number, size = ITEM_MAX): UploadPartRequest => ({
  action: "part",
  ...TARGET,
  upload: "u1",
  size,
  number,
  bytes: new Uint8Array(count),
});
const finish = (size: number, receipts: readonly string[]): UploadFinishRequest => ({
  action: "finish",
  ...TARGET,
  upload: "u1",
  expected: ABSENT,
  size,
  receipts,
});
const ABORT: UploadAbortRequest = { action: "abort", ...TARGET, upload: "u1" };

/** One request of each action, each admitted for the kind `item`. */
const EVERY: readonly UploadRequest[] = [
  LOOK,
  whole(),
  begin(ITEM_MAX),
  part(1, UPLOAD_PART_BYTES),
  finish(ITEM_MAX, ["a", "b", "c"]),
  ABORT,
];

test("the upload actions and bounds", () => {
  expect<readonly string[]>([...UPLOAD_ACTIONS]).toEqual(["look", "whole", "begin", "part", "finish", "abort"]);
  expect(Object.isFrozen(UPLOAD_ACTIONS)).toBe(true);
  expect(UPLOAD_PART_BYTES).toBe(8 * 1024 * 1024);
  expect(UPLOAD_PARTS_MAX).toBe(10_000);
  expect(UPLOAD_NOTICES_MAX).toBe(16);
  expect(UPLOAD_TEXT_MAX).toEqual({
    revision: 2_048,
    mediaType: 1_024,
    upload: 2_048,
    receipt: 256,
    sentence: 4_096,
  });
  expect(Object.isFrozen(UPLOAD_TEXT_MAX)).toBe(true);
});

describe("checkUploadRequest", () => {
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
      kind("item", { takesUpload: { maxBytes: ITEM_MAX } }),
      kind("small", { takesUpload: { maxBytes: SMALL_MAX } }),
      kind("one-part", { takesUpload: { maxBytes: UPLOAD_PART_BYTES } }),
      kind("vast", { takesUpload: { maxBytes: Number.MAX_SAFE_INTEGER } }),
      kind("key", { takesUpload: { maxBytes: SMALL_MAX }, enumeratedBy: "key-browser" }),
      kind("note", { hasContent: true }),
    ],
    containersNameKinds: false,
    tablesAreDerivedGroupings: false,
    agentWalkScope: null,
    schemaDiffScope: null,
  });
  const member = (name: string): CallRefusal => ({ rule: "request-upload-value-refused", pointer: `/${name}`, name });
  const NOT_STATED: CallRefusal = { rule: "request-upload-not-stated", pointer: "/kind" };
  const NO_PARTS: CallRefusal = { rule: "request-upload-parts-not-stated", pointer: "/action", name: "action" };
  const check = (request: unknown) => checkUploadRequest(model, request as UploadRequest);

  test("each action's request is admitted for a kind that takes it, at a path the model admits", () => {
    for (const request of EVERY) expect(check(request)).toEqual([]);
    expect(check({ ...whole(), expected: { state: "revision", revision: marker() } })).toEqual([]);
    // A kind the key browser enumerates is addressed by a path of any depth.
    expect(check({ ...whole(), kind: "key", path: ["a", "b", "c", "d"] })).toEqual([]);
  });

  test("a kind that takes no upload, an unstated kind and a path outside the model are refused for every action", () => {
    for (const request of EVERY) {
      // Having content is not taking an upload, and nothing is said of a member whose bound the kind does not state.
      expect(check({ ...request, kind: "note", upload: "" })).toEqual([NOT_STATED]);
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
      'The request names at "/kind" an object kind the engine\'s object model does not state takes an upload, so the call was not made.',
    );
  });

  test("a kind whose largest file fits one part is sent look and whole alone", () => {
    for (const id of ["small", "one-part"]) {
      expect(check({ ...LOOK, kind: id })).toEqual([]);
      expect(check({ ...whole(), kind: id })).toEqual([]);
      for (const request of [begin(UPLOAD_PART_BYTES + 1), part(3, 3), finish(UPLOAD_PART_BYTES + 1, []), ABORT]) {
        expect(check({ ...request, kind: id })).toEqual([NO_PARTS]);
      }
    }
    // One byte more than a part, and the kind takes parts: two.
    const split = composeObjectModel({
      containerPathShapes: "exact",
      containerNameSpelling: null,
      containerLevels: [],
      objectKinds: [kind("item", { takesUpload: { maxBytes: UPLOAD_PART_BYTES + 1 } })],
      containersNameKinds: false,
      tablesAreDerivedGroupings: false,
      agentWalkScope: null,
      schemaDiffScope: null,
    });
    const at = { path: ["box"] };
    expect(checkUploadRequest(split, { ...begin(UPLOAD_PART_BYTES + 1), ...at })).toEqual([]);
    expect(checkUploadRequest(split, { ...part(2, 1, UPLOAD_PART_BYTES + 1), ...at })).toEqual([]);
    expect(callRefusalSentence(NO_PARTS)).toBe(
      'The request names at "/action" an action of an upload in parts for an object kind whose largest file fits one part, so the call was not made.',
    );
  });

  test("a whole holds none up to one part's bytes, and no more than its kind takes", () => {
    expect(check(whole(new Uint8Array(0)))).toEqual([]);
    expect(check(whole(new Uint8Array(UPLOAD_PART_BYTES)))).toEqual([]);
    expect(check(whole(new Uint8Array(UPLOAD_PART_BYTES + 1)))).toEqual([member("bytes")]);
    expect(check({ ...whole(new Uint8Array(SMALL_MAX)), kind: "small" })).toEqual([]);
    expect(check({ ...whole(new Uint8Array(SMALL_MAX + 1)), kind: "small" })).toEqual([member("bytes")]);
    expect(callRefusalSentence(member("bytes"))).toBe(
      'The request carries the field "bytes" at "/bytes" that is missing or outside what an object upload request takes there, so the call was not made.',
    );
  });

  test("a begin names a size one part cannot hold and its kind takes", () => {
    expect(check(begin(UPLOAD_PART_BYTES + 1))).toEqual([]);
    expect(check(begin(ITEM_MAX))).toEqual([]);
    for (const size of [UPLOAD_PART_BYTES, ITEM_MAX + 1, 0, -1, ITEM_MAX - 0.5, Number.NaN, String(ITEM_MAX), null]) {
      expect(check(begin(size as number))).toEqual([member("size")]);
    }
    // Whatever a kind states, no file is larger than the parts an upload may have.
    const vast = { ...begin(UPLOAD_PARTS_MAX * UPLOAD_PART_BYTES), kind: "vast" };
    expect(check(vast)).toEqual([]);
    expect(check({ ...vast, size: vast.size + 1 })).toEqual([member("size")]);
  });

  test("a part names a size its begin may state, a number that size has, and holds exactly that part of it", () => {
    const full = UPLOAD_PART_BYTES;
    for (const number of [1, 2]) {
      expect(check(part(number, full))).toEqual([]);
      // A short part that is not the last would shift every byte after it.
      for (const count of [0, 1, 3, full - 1, full + 1]) expect(check(part(number, count))).toEqual([member("bytes")]);
    }
    expect(check(part(3, 3))).toEqual([]);
    for (const count of [0, 2, 4, full]) expect(check(part(3, count))).toEqual([member("bytes")]);
    // The size decides, not the largest file the kind takes: the same number is the last part of a smaller file.
    expect(check(part(2, 1, full + 1))).toEqual([]);
    expect(check(part(2, full, full + 1))).toEqual([member("bytes")]);
    expect(check(part(3, 1, full + 1))).toEqual([member("number")]);
    // A size the parts divide evenly ends with a full part, and has none after it.
    expect(check(part(2, full, 2 * full))).toEqual([]);
    expect(check(part(2, full - 1, 2 * full))).toEqual([member("bytes")]);
    expect(check(part(3, 0, 2 * full))).toEqual([member("number")]);
    // A number that is none has no length to hold the bytes to, and a size that is none has no number either.
    for (const number of [0, 4, -1, 1.5, Number.NaN, "1", null]) {
      expect(check(part(number as number, 1))).toEqual([member("number")]);
    }
    for (const size of [full, ITEM_MAX + 1, 0, -1, ITEM_MAX - 0.5, Number.NaN, String(ITEM_MAX), null]) {
      expect(check(part(1, full, size as number))).toEqual([member("size")]);
      expect(check(part(0, 0, size as number))).toEqual([member("size")]);
    }
    const { size: _left, ...sizeless } = part(1, full);
    expect(check(sizeless)).toEqual([member("size")]);
    const most = UPLOAD_PARTS_MAX * full;
    expect(check({ ...part(UPLOAD_PARTS_MAX, full, most), kind: "vast" })).toEqual([]);
    expect(check({ ...part(UPLOAD_PARTS_MAX + 1, 1, most), kind: "vast" })).toEqual([member("number")]);
    expect(check({ ...part(UPLOAD_PARTS_MAX + 1, 1, most + 1), kind: "vast" })).toEqual([member("size")]);
  });

  test("a file cut by uploadPartBytes is admitted part by part, and its parts are the file", () => {
    for (const size of [UPLOAD_PART_BYTES + 1, 2 * UPLOAD_PART_BYTES - 1, 2 * UPLOAD_PART_BYTES, ITEM_MAX]) {
      let put = 0;
      let number = 0;
      while (put < size) {
        number += 1;
        const count = uploadPartBytes({ size, number });
        expect(check(part(number, count, size))).toEqual([]);
        put += count;
      }
      expect(put).toBe(size);
      expect(
        check(
          finish(
            size,
            Array.from({ length: number }, () => "r"),
          ),
        ),
      ).toEqual([]);
    }
    expect(uploadPartBytes({ size: ITEM_MAX, number: 1 })).toBe(8_388_608);
    expect(uploadPartBytes({ size: ITEM_MAX, number: 3 })).toBe(3);
  });

  test("a finish carries one receipt for each part of its size", () => {
    expect(check(finish(UPLOAD_PART_BYTES + 1, ["a", "b"]))).toEqual([]);
    expect(check(finish(2 * UPLOAD_PART_BYTES, ["a", "b"]))).toEqual([]);
    expect(check(finish(ITEM_MAX, ["a", "b", "c"]))).toEqual([]);
    for (const receipts of [[], ["a", "b"], ["a", "b", "c", "d"], null, "abc", { 0: "a", 1: "b", 2: "c", length: 3 }]) {
      expect(check(finish(ITEM_MAX, receipts as string[]))).toEqual([member("receipts")]);
    }
    const longest = "r".repeat(UPLOAD_TEXT_MAX.receipt);
    expect(check(finish(ITEM_MAX, [longest, longest, longest]))).toEqual([]);
    for (const receipt of ["", `${longest}r`, 7, null, undefined]) {
      expect(check(finish(ITEM_MAX, ["a", "b", receipt as string]))).toEqual([member("receipts")]);
    }
    // A hole is no receipt.
    const holed = ["a", "b", "c"];
    delete holed[1];
    expect(check(finish(ITEM_MAX, holed))).toEqual([member("receipts")]);
    // The count is the size's, so a size that is none is refused alone.
    expect(check(finish(UPLOAD_PART_BYTES, ["a"]))).toEqual([member("size")]);
    expect(check(finish(ITEM_MAX + 1, ["a", "b", "c"]))).toEqual([member("size")]);
    const most = Array.from({ length: UPLOAD_PARTS_MAX }, () => "a");
    const vast = { ...finish(UPLOAD_PARTS_MAX * UPLOAD_PART_BYTES, most), kind: "vast" };
    expect(check(vast)).toEqual([]);
    expect(check({ ...vast, size: vast.size + 1, receipts: [...most, "a"] })).toEqual([member("size")]);
  });

  test("what the target is taken to be is one of its two closed forms", () => {
    const longest = "r".repeat(UPLOAD_TEXT_MAX.revision);
    const refused: unknown[] = [
      undefined,
      null,
      "absent",
      [],
      {},
      { state: "present" },
      { state: "absent", revision: "r1" },
      { state: "absent", revision: undefined },
      { state: "revision" },
      { state: "revision", revision: "" },
      { state: "revision", revision: `${longest}r` },
      { state: "revision", revision: 7 },
      { state: "revision", revision: "r1", size: 4 },
      Object.create({ state: "absent" }),
      Object.assign(new (class Target {})(), { state: "absent" }),
    ];
    for (const request of [whole(), begin(ITEM_MAX), finish(ITEM_MAX, ["a", "b", "c"])]) {
      expect(check({ ...request, expected: { state: "revision", revision: longest } })).toEqual([]);
      for (const expected of refused) expect(check({ ...request, expected })).toEqual([member("expected")]);
    }
  });

  test("a media type is a text within its bound or null, and never left out", () => {
    const longest = "m".repeat(UPLOAD_TEXT_MAX.mediaType);
    for (const request of [whole(), begin(ITEM_MAX)]) {
      expect(check({ ...request, mediaType: longest })).toEqual([]);
      expect(check({ ...request, mediaType: null })).toEqual([]);
      for (const mediaType of ["", `${longest}m`, 7, undefined]) {
        expect(check({ ...request, mediaType })).toEqual([member("mediaType")]);
      }
    }
  });

  test("the upload's text is held to its bound by every action that hands it back", () => {
    const longest = "u".repeat(UPLOAD_TEXT_MAX.upload);
    for (const request of [part(3, 3), finish(ITEM_MAX, ["a", "b", "c"]), ABORT]) {
      expect(check({ ...request, upload: longest })).toEqual([]);
      for (const upload of ["", `${longest}u`, 7, null, undefined]) {
        expect(check({ ...request, upload })).toEqual([member("upload")]);
      }
    }
  });

  test("an action outside the vocabulary is refused, and nothing it carries is read", () => {
    for (const action of ["resume", "__proto__", undefined, 1]) {
      for (const id of ["item", "small"]) {
        expect(check({ ...ABORT, kind: id, upload: "", resume: 1, action })).toEqual([member("action")]);
      }
    }
  });

  test("a key its action's form does not state is refused by name, whatever it holds, and its getter never called", () => {
    const secret = marker();
    let called = false;
    for (const request of EVERY) {
      for (const [key, name] of [
        ["resume", "resume"],
        ["a/b~c", "a/b~c"],
        ["", ""],
        ["__proto__", "__proto__"],
        [Symbol("tag"), "Symbol(tag)"],
      ] as const) {
        const pointer = `/${name.replace("~", "~0").replace("/", "~1")}`;
        const strange = { rule: "request-upload-value-refused", pointer, name } as const;
        for (const value of [secret, undefined]) {
          const sent = Object.defineProperty({ ...request }, key, { value, enumerable: value !== undefined });
          const refusals = check(sent);
          expect(refusals).toEqual([strange]);
          expect(refusals.map(callRefusalSentence).join(" ")).not.toContain(secret);
        }
        const accessor = Object.defineProperty({ ...request }, key, {
          get() {
            called = true;
          },
        });
        expect(check(accessor)).toEqual([strange]);
      }
    }
    expect(called).toBe(false);
    // A member of another action is a key this one does not state, so a request is never a mix of two.
    expect(check({ ...LOOK, bytes: new Uint8Array(1) })).toEqual([member("bytes")]);
    expect(check({ ...whole(), size: 4 })).toEqual([member("size")]);
    expect(check({ ...begin(ITEM_MAX), upload: "u" })).toEqual([member("upload")]);
    expect(check({ ...part(3, 3), expected: ABSENT })).toEqual([member("expected")]);
    expect(check({ ...finish(ITEM_MAX, ["a", "b", "c"]), mediaType: null })).toEqual([member("mediaType")]);
    expect(check({ ...ABORT, size: 1, receipts: [] })).toEqual([member("size"), member("receipts")]);
    // A request whose keys cannot be listed states none of its form.
    const listless = new Proxy(ABORT, {
      ownKeys() {
        throw new Error("trap");
      },
    });
    expect(check(listless)).toEqual(["action", "path", "kind", "upload"].map(member));
  });

  test("a value that is not bytes, or whose count can change after it was read, is refused by a whole and a part alike", () => {
    const detached = new Uint8Array(4);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const values: unknown[] = [
      undefined,
      null,
      "abcd",
      [1, 2, 3, 4],
      new ArrayBuffer(4),
      new DataView(new ArrayBuffer(4)),
      new Uint8ClampedArray(4),
      new Uint16Array(4),
      Object.create(Uint8Array.prototype),
      new Proxy(new Uint8Array(4), {}),
      // It would put no bytes in the file's place.
      detached,
      new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 })),
      new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 }), 0, 4),
      new Uint8Array(new SharedArrayBuffer(4)),
      new Uint8Array(new SharedArrayBuffer(4, { maxByteLength: 8 })),
    ];
    for (const bytes of values) {
      expect(check({ ...whole(), bytes })).toEqual([member("bytes")]);
      expect(check({ ...part(2, 4, UPLOAD_PART_BYTES + 4), bytes })).toEqual([member("bytes")]);
    }
    const large = new Uint8Array(1_000);
    for (const bytes of [Buffer.from("abcd"), Buffer.from(large.buffer, 100, 4), large.subarray(100, 104)]) {
      expect(check(whole(bytes))).toEqual([]);
      expect(check({ ...part(2, 4, UPLOAD_PART_BYTES + 4), bytes })).toEqual([]);
    }
  });

  test("an own length that lies is not read", () => {
    const over = Object.defineProperty(new Uint8Array(UPLOAD_PART_BYTES + 1), "length", { value: 4 });
    expect(check(whole(over))).toEqual([member("bytes")]);
    const buffered = Object.defineProperty(new Uint8Array(new SharedArrayBuffer(4)), "buffer", {
      value: new ArrayBuffer(4),
    });
    expect(check(whole(buffered))).toEqual([member("bytes")]);
  });

  test("an accessor is refused without being called, a member whose reading throws is refused, and no refusal carries a value", () => {
    let called = false;
    const accessor = (target: object, key: string): object =>
      Object.defineProperty({ ...target }, key, {
        enumerable: true,
        get() {
          called = true;
          return (target as Json)[key];
        },
      });
    const finishing = finish(ITEM_MAX, ["a", "b", "c"]);
    for (const key of ["upload", "expected", "size", "receipts"]) {
      expect(check(accessor(finishing, key))).toEqual([member(key)]);
    }
    for (const key of ["expected", "mediaType", "bytes"]) expect(check(accessor(whole(), key))).toEqual([member(key)]);
    expect(check(accessor(part(3, 3), "number"))).toEqual([member("number")]);
    expect(check(accessor(part(3, 3), "size"))).toEqual([member("size")]);
    expect(check(accessor(ABORT, "action"))).toEqual([member("action")]);
    expect(check({ ...whole(), expected: accessor({ state: "revision", revision: "r1" }, "revision") })).toEqual([
      member("expected"),
    ]);
    const receipts = Object.defineProperty(["a", "b", "c"], 1, {
      get() {
        called = true;
        return "b";
      },
    });
    expect(check({ ...finishing, receipts })).toEqual([member("receipts")]);
    expect(called).toBe(false);

    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    expect(check({ ...finishing, receipts: proxy, expected: proxy })).toEqual([member("expected"), member("receipts")]);
    const throwing = new Proxy(ABORT, {
      getOwnPropertyDescriptor(target, key) {
        if (key === "upload") throw new Error("trap");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(check(throwing)).toEqual([member("upload")]);

    const secret = marker();
    const refusals = check({
      ...whole(secret),
      kind: "item",
      expected: { state: secret },
      mediaType: secret.repeat(99),
    });
    expect(refusals).toEqual([member("expected"), member("mediaType"), member("bytes")]);
    expect(JSON.stringify(refusals) + refusals.map(callRefusalSentence).join(" ")).not.toContain(secret);
  });

  test("every upload rule is one of the vocabulary", () => {
    for (const rule of [
      "request-upload-not-stated",
      "request-upload-parts-not-stated",
      "request-upload-value-refused",
      "upload-answer-unreadable",
      "upload-write-answer-unreadable",
      "upload-begin-answer-unreadable",
    ] as const) {
      expect(CALL_REFUSAL_RULES).toContain(rule);
    }
  });
});

describe("checkUploadAnswer", () => {
  type Rule = "upload-answer-unreadable" | "upload-write-answer-unreadable" | "upload-begin-answer-unreadable";
  const refusal = (rule: Rule, pointer: string, name?: string): CallRefusal =>
    name === undefined ? { rule, pointer } : { rule, pointer, name };
  /** Of a look, a part or an abort, which make no object. */
  const unreadable = (pointer: string, name?: string) => refusal("upload-answer-unreadable", pointer, name);
  /** Of a whole or a finish, which may have made the object. */
  const unreadWrite = (pointer: string, name?: string) => refusal("upload-write-answer-unreadable", pointer, name);
  /** Of a begin, which may have left an upload open. */
  const unreadBegin = (pointer: string, name?: string) => refusal("upload-begin-answer-unreadable", pointer, name);
  const unreadBy = (request: UploadRequest) =>
    request.action === "begin"
      ? unreadBegin
      : request.action === "whole" || request.action === "finish"
        ? unreadWrite
        : unreadable;
  const refusalsOf = (request: UploadRequest, answer: unknown): readonly CallRefusal[] => {
    const check = checkUploadAnswer(request, answer);
    return check.kind === "refused" ? check.refusals : [];
  };
  const deepFrozen = (value: unknown): boolean =>
    typeof value !== "object" || value === null || (Object.isFrozen(value) && Object.values(value).every(deepFrozen));

  const WHOLE = whole(new Uint8Array(4));
  const FINISH = finish(ITEM_MAX, ["a", "b", "c"]);
  const there = (more: Json = {}): Json => ({ there: { size: 5, revision: "r1", replaced: "It is gone.", ...more } });
  const sentences: readonly unknown[] = ["", " \n", "s".repeat(UPLOAD_TEXT_MAX.sentence + 1), 7, null];

  test("each form of each action is read into a deeply frozen copy no later change of the answer reaches", () => {
    const cases: readonly (readonly [UploadRequest, Json])[] = [
      [LOOK, { there: null }],
      [LOOK, there()],
      [LOOK, { refused: marker() }],
      [WHOLE, { size: 4, notices: [] }],
      [WHOLE, { size: 4, notices: [marker(), marker()] }],
      [WHOLE, { changed: true }],
      [WHOLE, { unconfirmed: marker() }],
      [begin(ITEM_MAX), { upload: marker() }],
      [begin(ITEM_MAX), { changed: true }],
      [part(3, 3), { receipt: marker() }],
      [FINISH, { size: ITEM_MAX, notices: [marker()] }],
      [FINISH, { changed: true }],
      [FINISH, { unconfirmed: marker() }],
      [ABORT, { aborted: true }],
    ];
    for (const [request, answer] of cases) {
      const before = structuredClone(answer);
      const check = checkUploadAnswer(request, answer);
      expect(check).toEqual({ kind: "read", answer: before as never });
      expect(check.kind === "read" && deepFrozen(check.answer)).toBe(true);
      if (answer.there) answer.there.revision = "r2";
      answer.notices?.push("later");
      for (const key of Object.keys(answer)) if (key !== "there" && key !== "notices") answer[key] = "later";
      expect(check).toEqual({ kind: "read", answer: before as never });
    }
  });

  test("a look states what is there within its bounds, or refuses the name in a sentence", () => {
    expect(refusalsOf(LOOK, there({ size: 0 }))).toEqual([]);
    expect(refusalsOf(LOOK, there({ size: Number.MAX_SAFE_INTEGER }))).toEqual([]);
    expect(refusalsOf(LOOK, there({ revision: "r".repeat(UPLOAD_TEXT_MAX.revision) }))).toEqual([]);
    expect(refusalsOf(LOOK, there({ replaced: "s".repeat(UPLOAD_TEXT_MAX.sentence) }))).toEqual([]);
    expect(refusalsOf(LOOK, { refused: "s".repeat(UPLOAD_TEXT_MAX.sentence) })).toEqual([]);
    for (const size of [-1, 1.5, Number.NaN, "5", null, undefined]) {
      expect(refusalsOf(LOOK, there({ size }))).toEqual([unreadable("/there/size")]);
    }
    for (const revision of ["", "r".repeat(UPLOAD_TEXT_MAX.revision + 1), 7, null]) {
      expect(refusalsOf(LOOK, there({ revision }))).toEqual([unreadable("/there/revision")]);
    }
    for (const sentence of sentences) {
      expect(refusalsOf(LOOK, there({ replaced: sentence }))).toEqual([unreadable("/there/replaced")]);
      expect(refusalsOf(LOOK, { refused: sentence })).toEqual([unreadable("/refused")]);
    }
    expect(refusalsOf(LOOK, there({ mediaType: "m" }))).toEqual([unreadable("/there/mediaType", "mediaType")]);
    expect(refusalsOf(LOOK, { there: false })).toEqual([unreadable("/there")]);
    expect(refusalsOf(LOOK, { there: undefined })).toEqual([unreadable("/there")]);
    expect(refusalsOf(LOOK, {})).toEqual([unreadable("/there")]);
    expect(refusalsOf(LOOK, { there: null, refused: "no" })).toEqual([unreadable("/there", "there")]);
    expect(refusalsOf(LOOK, { changed: true })).toEqual([unreadable("/changed", "changed"), unreadable("/there")]);
  });

  test("an upload that is done states exactly the bytes its request put, and any other count is refused with both", () => {
    for (const [request, put] of [
      [WHOLE, 4],
      [whole(new Uint8Array(0)), 0],
      [FINISH, ITEM_MAX],
    ] as const) {
      expect(refusalsOf(request, { size: put, notices: [] })).toEqual([]);
      for (const size of [put + 1, put + 7]) {
        expect(refusalsOf(request, { size, notices: [] })).toEqual([{ ...unreadWrite("/size"), limit: put, size }]);
      }
      for (const size of [-1, 1.5, String(put), null]) {
        expect(refusalsOf(request, { size, notices: [] })).toEqual([unreadWrite("/size")]);
      }
    }
    expect(refusalsOf(WHOLE, { size: 3, notices: [] })).toEqual([{ ...unreadWrite("/size"), limit: 4, size: 3 }]);
    // A request that puts no countable bytes has nothing to be done with.
    expect(refusalsOf(whole("abcd"), { size: 4, notices: [] })).toEqual([unreadWrite("/size")]);
    expect(callRefusalSentence({ ...unreadWrite("/size"), limit: 4, size: 3 })).toBe(
      'The object upload answer states 3 bytes at "/size", where the request put 4 bytes, so Studio did not read it, though the package answered that the object was written.',
    );
  });

  test("the notices are a closed list of sentences within its bound", () => {
    const done = (notices: unknown): Json => ({ size: 4, notices });
    const many = (count: number) => Array.from({ length: count }, () => "n");
    expect(refusalsOf(WHOLE, done(many(UPLOAD_NOTICES_MAX)))).toEqual([]);
    expect(refusalsOf(WHOLE, done(["s".repeat(UPLOAD_TEXT_MAX.sentence)]))).toEqual([]);
    expect(refusalsOf(WHOLE, done(many(UPLOAD_NOTICES_MAX + 1)))).toEqual([unreadWrite("/notices")]);
    for (const notices of [undefined, null, "n", { length: 0 }]) {
      expect(refusalsOf(WHOLE, done(notices))).toEqual([unreadWrite("/notices")]);
    }
    for (const sentence of sentences) {
      expect(refusalsOf(WHOLE, done(["n", sentence]))).toEqual([unreadWrite("/notices/1")]);
    }
    expect(refusalsOf(WHOLE, done(Object.assign(["n"], { extra: 1 })))).toEqual([
      unreadWrite("/notices/extra", "extra"),
    ]);
  });

  test("a badly answered write says that the server may have carried it out, and a look, a part and an abort do not", () => {
    const value = (at: string) =>
      `The object upload answer value at ${at} is missing, an accessor, or not what the provider contract allows there for the request, so Studio did not read it`;
    const key =
      'The object upload answer has the key "etag" at "/etag", which the provider contract does not define there, so Studio did not read it';
    const stored =
      "; the server may have stored the object all the same, so look at what is there before you try again";
    const open =
      "; the server may have carried the request out all the same and left an upload open, so look at what is there before you try again";
    const sentencesOf = (request: UploadRequest, answer: unknown) =>
      refusalsOf(request, answer).map(callRefusalSentence);
    for (const [requests, after] of [
      [[WHOLE, FINISH], stored],
      [[begin(ITEM_MAX)], open],
      [[LOOK, part(3, 3), ABORT], ""],
    ] as const) {
      for (const request of requests) {
        // No answer, and an answer with a member missing and a key it cannot have.
        expect(sentencesOf(request, undefined)).toEqual([`${value("the top level")}${after}.`]);
        const strange = sentencesOf(request, { etag: "e" });
        expect(strange[0]).toBe(`${key}${after}.`);
        expect(strange.length).toBeGreaterThan(1);
        for (const sentence of strange.slice(1)) {
          expect(sentence).toBe(`${value(sentence.split(" ")[6] as string)}${after}.`);
        }
      }
    }
  });

  test("a write whose outcome is not known answers one sentence, alone, and no other action has that form", () => {
    for (const request of [WHOLE, FINISH]) {
      expect(refusalsOf(request, { unconfirmed: "s".repeat(UPLOAD_TEXT_MAX.sentence) })).toEqual([]);
      for (const sentence of sentences) {
        expect(refusalsOf(request, { unconfirmed: sentence })).toEqual([unreadWrite("/unconfirmed")]);
      }
      expect(refusalsOf(request, { unconfirmed: "Look.", size: 4, notices: [] })).toEqual([
        unreadWrite("/size", "size"),
        unreadWrite("/notices", "notices"),
      ]);
      expect(refusalsOf(request, { changed: true, unconfirmed: "Look." })).toEqual([
        unreadWrite("/unconfirmed", "unconfirmed"),
      ]);
    }
    for (const request of [LOOK, begin(ITEM_MAX), part(3, 3), ABORT]) {
      expect(refusalsOf(request, { unconfirmed: "Look." })).toContainEqual(
        unreadBy(request)("/unconfirmed", "unconfirmed"),
      );
    }
  });

  test("a begin and a part answer one text within its bound", () => {
    for (const [request, key, max] of [
      [begin(ITEM_MAX), "upload", UPLOAD_TEXT_MAX.upload],
      [part(3, 3), "receipt", UPLOAD_TEXT_MAX.receipt],
    ] as const) {
      expect(refusalsOf(request, { [key]: "x".repeat(max) })).toEqual([]);
      for (const text of ["", "x".repeat(max + 1), 7, null, undefined]) {
        expect(refusalsOf(request, { [key]: text })).toEqual([unreadBy(request)(`/${key}`)]);
      }
      expect(refusalsOf(request, { [key]: "x", etag: "e" })).toEqual([unreadBy(request)("/etag", "etag")]);
    }
  });

  test("changed and aborted are read alone and as true only", () => {
    for (const [request, key] of [
      [WHOLE, "changed"],
      [begin(ITEM_MAX), "changed"],
      [FINISH, "changed"],
      [ABORT, "aborted"],
    ] as const) {
      for (const value of [false, "true", 1, null]) {
        expect(refusalsOf(request, { [key]: value })).toEqual([unreadBy(request)(`/${key}`)]);
      }
    }
    expect(refusalsOf(WHOLE, { changed: true, size: 4, notices: [] })).toEqual([
      unreadWrite("/size", "size"),
      unreadWrite("/notices", "notices"),
    ]);
    expect(refusalsOf(begin(ITEM_MAX), { changed: true, upload: "u" })).toEqual([unreadBegin("/upload", "upload")]);
    expect(refusalsOf(ABORT, {})).toEqual([unreadable("/aborted")]);
    // A part and an abort have no target to have changed.
    expect(refusalsOf(part(3, 3), { changed: true })).toEqual([
      unreadable("/changed", "changed"),
      unreadable("/receipt"),
    ]);
    expect(refusalsOf(ABORT, { changed: true })).toEqual([unreadable("/changed", "changed"), unreadable("/aborted")]);
  });

  test("another action's form, a value that is no record and a getter are refused, the getter never called", () => {
    expect(refusalsOf(begin(ITEM_MAX), { size: ITEM_MAX, notices: [] })).toContainEqual(unreadBegin("/upload"));
    expect(refusalsOf(FINISH, { receipt: "r" })).toContainEqual(unreadWrite("/receipt", "receipt"));
    let called = false;
    for (const request of EVERY) {
      for (const answer of [undefined, null, "text", [], new Uint8Array(3)]) {
        expect(refusalsOf(request, answer)).toEqual([unreadBy(request)("")]);
      }
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      expect(refusalsOf(request, proxy)).toEqual([unreadBy(request)("")]);
    }
    for (const [request, key] of [
      [LOOK, "there"],
      [LOOK, "refused"],
      [begin(ITEM_MAX), "upload"],
      [part(3, 3), "receipt"],
      [ABORT, "aborted"],
    ] as const) {
      const accessor = Object.defineProperty({}, key, {
        enumerable: true,
        get() {
          called = true;
        },
      });
      expect(refusalsOf(request, accessor)).toEqual([unreadBy(request)(`/${key}`)]);
    }
    expect(called).toBe(false);
  });
});
