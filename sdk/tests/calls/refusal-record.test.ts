/**
 * A call refusal's record: every `CallRefusalError` carries a frozen record of its refusals under `CALL_REFUSAL_KEY`,
 * a key from the runtime's global symbol registry, and `callRefusalRecord` reads it from any value, so a host reads a
 * refusal thrown by another copy of the SDK without its class or its name.
 */
import { describe, expect, test } from "bun:test";
import {
  CALL_REFUSAL_KEY,
  type CallRefusal,
  CallRefusalError,
  type CallRefusalRecord,
  callRefusalRecord,
} from "@libredb/provider-sdk/calls";

const BUDGET: CallRefusal = { rule: "batch-over-rows", pointer: "/rows", limit: 10, size: 12 };
const FIELD: CallRefusal = { rule: "request-field-not-honoured", pointer: "/maxRows", name: "maxRows" };

/** An `Error` carrying `record` under the registry's symbol, as another copy of the SDK brands its refusal. */
function brandedByHand(record: unknown): Error {
  const error = new Error("a refusal of another copy");
  Object.defineProperty(error, Symbol.for("libredb.call-refusal"), { value: record });
  return error;
}

describe("a call refusal's record", () => {
  test("the key is the global registry's symbol libredb.call-refusal", () => {
    expect<symbol>(CALL_REFUSAL_KEY).toBe(Symbol.for("libredb.call-refusal"));
  });

  test("a thrown CallRefusalError carries its refusals, frozen, under the key, and keeps its name and message", () => {
    const cause = new Error("aborted");
    let thrown: unknown;
    try {
      throw new CallRefusalError([BUDGET, FIELD], { cause });
    } catch (error) {
      thrown = error;
    }
    if (!(thrown instanceof CallRefusalError)) throw new Error("expected a CallRefusalError");
    const descriptor = Object.getOwnPropertyDescriptor(thrown, CALL_REFUSAL_KEY);
    expect(descriptor).toMatchObject({ enumerable: false, writable: false, configurable: false });
    const record: CallRefusalRecord = thrown[CALL_REFUSAL_KEY];
    expect(record).toEqual({ refusals: [BUDGET, FIELD] });
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.refusals)).toBe(true);
    expect(record.refusals.every((refusal) => Object.isFrozen(refusal))).toBe(true);
    expect(record.refusals[0]).not.toBe(BUDGET);
    expect(thrown.name).toBe("CallRefusalError");
    expect(thrown.message).toBe(new CallRefusalError([BUDGET, FIELD]).message);
    expect(thrown.refusals).toEqual([BUDGET, FIELD]);
    expect(thrown.cause).toBe(cause);
    expect(callRefusalRecord(thrown)).toEqual({ refusals: [BUDGET, FIELD] });
  });

  test("a member stated as undefined is left out of the record", () => {
    const error = new CallRefusalError([{ rule: "facet-not-offered", pointer: "", name: undefined }]);
    expect(Reflect.ownKeys(error[CALL_REFUSAL_KEY].refusals[0] ?? {})).toEqual(["rule", "pointer"]);
  });

  test("a record another copy of the SDK branded is read, fresh and frozen", () => {
    const hand = { refusals: [{ ...BUDGET }, { ...FIELD }] };
    const read = callRefusalRecord(brandedByHand(hand));
    expect(read).toEqual({ refusals: [BUDGET, FIELD] });
    expect(read).not.toBe(hand);
    expect(Object.isFrozen(read)).toBe(true);
    expect(Object.isFrozen(read?.refusals)).toBe(true);
  });

  test("a value that carries no record answers null", () => {
    for (const value of [
      undefined,
      null,
      "CallRefusalError",
      42,
      new Error("plain"),
      Object.assign(new Error("named only"), { name: "CallRefusalError", refusals: [BUDGET] }),
      {},
    ]) {
      expect(callRefusalRecord(value)).toBeNull();
    }
  });

  test("a malformed record is refused naming the member, never its value", () => {
    const cases: [unknown, string][] = [
      ["not a record", "The call refusal record is not a plain object."],
      [[], "The call refusal record is not a plain object."],
      [{ refusals: [], extra: 1 }, "The call refusal record holds a member other than refusals."],
      [{}, "The call refusal record's refusals is not an array."],
      [{ refusals: "secret" }, "The call refusal record's refusals is not an array."],
      [{ refusals: [7] }, "The call refusal record's refusals[0] is not a plain object."],
      [
        { refusals: [BUDGET, { ...FIELD, value: "secret" }] },
        "The call refusal record's refusals[1] holds a member other than rule, pointer, name, limit and size.",
      ],
      [
        { refusals: [{ rule: "secret", pointer: "" }] },
        "The call refusal record's refusals[0].rule is not one of CALL_REFUSAL_RULES.",
      ],
      [
        { refusals: [{ rule: "facet-not-offered", pointer: 1 }] },
        "The call refusal record's refusals[0].pointer is not a string.",
      ],
      [
        { refusals: [{ rule: "facet-not-offered", pointer: "", name: 1 }] },
        "The call refusal record's refusals[0].name is not a string.",
      ],
      [
        { refusals: [{ rule: "batch-over-rows", pointer: "", limit: "secret" }] },
        "The call refusal record's refusals[0].limit is not a number.",
      ],
      [
        { refusals: [{ rule: "batch-over-rows", pointer: "", size: "secret" }] },
        "The call refusal record's refusals[0].size is not a number.",
      ],
    ];
    for (const [record, sentence] of cases) {
      expect(() => callRefusalRecord(brandedByHand(record))).toThrow(new TypeError(sentence));
    }
  });

  test("a record, a list, an item or a member behind an accessor is refused, and no getter runs", () => {
    let ran = false;
    const getter = {
      get() {
        ran = true;
        return [];
      },
    };
    const accessorRecord = new Error("accessor record");
    Object.defineProperty(accessorRecord, CALL_REFUSAL_KEY, getter);
    expect(() => callRefusalRecord(accessorRecord)).toThrow(new TypeError("The call refusal record is an accessor."));
    expect(() => callRefusalRecord(brandedByHand(Object.defineProperty({}, "refusals", getter)))).toThrow(
      new TypeError("The call refusal record's refusals is an accessor."),
    );
    expect(() => callRefusalRecord(brandedByHand({ refusals: Object.defineProperty([], "0", getter) }))).toThrow(
      new TypeError("The call refusal record's refusals[0] is an accessor."),
    );
    expect(() =>
      callRefusalRecord(brandedByHand({ refusals: [Object.defineProperty({ pointer: "" }, "rule", getter)] })),
    ).toThrow(new TypeError("The call refusal record's refusals[0].rule is an accessor."));
    expect(ran).toBe(false);
  });

  test("a hole in the list is refused", () => {
    const refusals: CallRefusal[] = [];
    refusals.length = 1;
    expect(() => callRefusalRecord(brandedByHand({ refusals }))).toThrow(
      new TypeError("The call refusal record's refusals[0] is missing."),
    );
  });

  test("a CallRefusalError constructed with a malformed refusal is refused as the reader refuses it", () => {
    const malformed: unknown = { rule: "secret", pointer: "" };
    expect(() => Reflect.construct(CallRefusalError, [[malformed]])).toThrow(
      new TypeError("The call refusal record's refusals[0].rule is not one of CALL_REFUSAL_RULES."),
    );
  });
});
