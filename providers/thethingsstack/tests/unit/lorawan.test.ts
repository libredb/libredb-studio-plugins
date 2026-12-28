/** The live check's simulator signs its frames with AES-CMAC, held here to the examples of RFC 4493. */
import { expect, test } from "bun:test";
import { cmac } from "../live/lorawan";

const KEY = Buffer.from("2b7e151628aed2a6abf7158809cf4f3c", "hex");
const MESSAGE = Buffer.from("6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411", "hex");

test.each([
  [0, "bb1d6929e95937287fa37d129b756746"],
  [16, "070a16b46b4d4144f79bdd9dd04a287c"],
  [40, "dfa66747de9ae63030ca32611497c827"],
])("the CMAC of %d bytes is the RFC's", (length, expected) => {
  expect(cmac(KEY, MESSAGE.subarray(0, length)).toString("hex")).toBe(expected);
});
