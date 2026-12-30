/** What tests/unit/charset.test.ts runs under Node.js: every pair of bytes in each encoding, as one digest. */
import { digestOfPairs } from "./pairs";

console.log(JSON.stringify(digestOfPairs()));
