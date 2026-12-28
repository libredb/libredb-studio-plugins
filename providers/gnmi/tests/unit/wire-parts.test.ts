/** The count of an answer's parts, against the encoder's own bytes, and what the decoder would read in another way. */
import { describe, expect, test } from "bun:test";
import { Budget, TooManyParts } from "../../src/budget";
import { MAX_PARTS } from "../../src/constants";
import { allowlistedServices } from "../../src/grpc-client";
import { GNMI_DESCRIPTOR } from "../../src/proto/descriptor";
import { MalformedAnswer } from "../../src/values";
import { countParts, wireShape } from "../../src/wire-parts";
import { held } from "../helpers/raw-target";

const SHAPES = {
  Capabilities: wireShape(GNMI_DESCRIPTOR, "gnmi", "CapabilityResponse"),
  Get: wireShape(GNMI_DESCRIPTOR, "gnmi", "GetResponse"),
  Subscribe: wireShape(GNMI_DESCRIPTOR, "gnmi", "SubscribeResponse"),
};
type Call = keyof typeof SHAPES;

const encoded = (call: Call, message: object): Uint8Array =>
  (allowlistedServices()[call] as { responseSerialize: (message: object) => Uint8Array }).responseSerialize(message);

/** What a budget has spent: how far it stands below the bound. */
function spentBy(spend: (budget: Budget) => void): number {
  const budget = new Budget();
  spend(budget);
  return (budget as unknown as { spent: number }).spent;
}

const partsOf = (call: Call, message: object): number =>
  spentBy((budget) => countParts(encoded(call, message), SHAPES[call], budget));
const walk = (bytes: Uint8Array | readonly number[]) => () =>
  countParts(Uint8Array.from(bytes), SHAPES.Get, new Budget());

describe("the count", () => {
  test("follows every field that holds a message", () => {
    const elem = { name: "a", key: { k: "v" } };
    // A part each: the notification, its prefix, the element, its name, its key, and the key's two halves.
    expect(partsOf("Get", { notification: [{ prefix: { elem: [elem] } }] })).toBe(7);
    const list = { leaflist_val: { element: [{ uint_val: "1" }, { uint_val: "2" }] } };
    // The notification, the update, its value, the list, two elements and their two numbers.
    expect(partsOf("Subscribe", { update: { update: [{ val: list }] } })).toBe(8);
    // The model, its two texts, the version, and the packed encodings: their field and a part for each.
    const capabilities = {
      supported_models: [{ name: "m", version: "1" }],
      supported_encodings: ["JSON", "PROTO"],
      gNMI_version: "0.8.0",
    };
    expect(partsOf("Capabilities", capabilities)).toBe(7);
    const wide = {
      update: [{ val: { double_val: 1.5 } }, { val: { float_val: 1.5 } }, { val: { int_val: "-1" }, duplicates: 7 }],
      timestamp: "9000000000000000000",
      atomic: true,
    };
    expect(partsOf("Get", { notification: [wide] })).toBe(13);
  });

  test("adds up over the messages of one call, and refuses the one past the bound", () => {
    const empties = (count: number) => Buffer.alloc(count * 2, Buffer.from([0x0a, 0]));
    const budget = new Budget();
    countParts(empties(MAX_PARTS), SHAPES.Get, budget);
    expect(() => countParts(empties(1), SHAPES.Get, budget)).toThrow(TooManyParts);
  });

  test("spends nothing for a message that does not fit, so the ones before it can still be read", () => {
    const budget = new Budget();
    expect(budget.fits(() => budget.spend(MAX_PARTS - 10))).toBe(true);
    const tooMany = Buffer.alloc(40, Buffer.from([0x0a, 0]));
    expect(budget.fits(() => countParts(tooMany, SHAPES.Get, budget))).toBe(false);
    expect(budget.fits(() => budget.spend(10))).toBe(true);
    const defect = () => {
      throw new RangeError("a defect");
    };
    expect(() => budget.fits(defect)).toThrow("a defect");
  });

  test("leaves bytes that end early to the decoder", () => {
    for (const bytes of [[0x0a, 5, 0x22, 90], [0x0a], [0x0a, 0xff]]) expect(walk(bytes)).not.toThrow();
  });

  test("an unknown field of a known form is passed over, as the decoder does", () => {
    expect(walk([0x78, 1, 0x7a, 1, 0, 0x79, 0, 0, 0, 0, 0, 0, 0, 0, 0x7d, 0, 0, 0, 0])).not.toThrow();
  });
});

describe("bytes the decoder reads in another way are refused", () => {
  const inNotification = (...bytes: number[]) => held(1, Uint8Array.from(bytes));

  test.each<[string, Uint8Array | readonly number[]]>([
    ["a group", inNotification(0x5b, 0x5c)],
    ["the end of a group", [0x0c]],
    ["a wire type nobody defined", [0x0e]],
    ["a tag with a bit past 32", [0x8a, 0x80, 0x80, 0x80, 0x10, 0]],
    ["a tag padded to six bytes", [0x8a, 0x80, 0x80, 0x80, 0x80, 0x00, 0]],
    ["a length with a bit past 32", [0x0a, 0x81, 0x80, 0x80, 0x80, 0x10, 0]],
    ["a message sent as a number", [0x08, 2, 0x22, 0]],
    ["a number sent as bytes", inNotification(0x0a, 2, 0x22, 0)],
    ["a truth value padded to six bytes", inNotification(0x30, 0x81, 0x80, 0x80, 0x80, 0x80, 0x00)],
    ["a number of eleven bytes", inNotification(0x08, ...Array<number>(10).fill(0x80), 0)],
  ])("%s", (_name, bytes) => {
    expect(walk(bytes)).toThrow(MalformedAnswer);
  });
});

test("a descriptor that names a type it does not hold is a defect, said by name", () => {
  const root = { nested: { p: { nested: { M: { fields: { a: { type: "Gone", id: 1 } } } } } } };
  expect(() => wireShape(root, "p", "M")).toThrow("Gone");
});
