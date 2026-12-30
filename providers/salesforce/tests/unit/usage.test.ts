/** The header that counts the org's calls. Its forms are those of the page on the Sforce-Limit-Info header. */
import { expect, test } from "bun:test";
import { isHigh, isScarce, usageOf, usageSentence } from "../../src/usage";

test.each([
  ["api-usage=10018/100000", { used: 10_018, allowed: 100_000 }],
  ["api-usage=25/15000; per-app-api-usage=17/250(appName=sample-connected-app)", { used: 25, allowed: 15_000 }],
  ["per-app-api-usage=17/250(appName=x), api-usage=25/15000", { used: 25, allowed: 15_000 }],
  ["api-usage=10018/100000; api-bursts=1/750", { used: 10_018, allowed: 100_000 }],
  ["per-app-api-usage=17/250(appName=sample)", undefined],
  ["api-usage=1/0", undefined],
  ["api-usage=/100", undefined],
  ["api-usage=1/2/3", undefined],
  ["api-usage=-1/100", undefined],
  ["api-usage=1234567890123/2", undefined],
  ["", undefined],
  [null, undefined],
])("%j", (header, usage) => {
  expect(usageOf(header)).toEqual(usage as never);
});

test("80% is high, and more than 90% leaves too little for columns nobody asked for", () => {
  const at = (used: number) => ({ high: isHigh({ used, allowed: 1_000 }), scarce: isScarce({ used, allowed: 1_000 }) });
  expect(at(799)).toEqual({ high: false, scarce: false });
  expect(at(800)).toEqual({ high: true, scarce: false });
  expect(at(900)).toEqual({ high: true, scarce: false });
  expect(at(901)).toEqual({ high: true, scarce: true });
});

test("the sentence holds the two figures alone", () => {
  expect(usageSentence({ used: 12_750, allowed: 15_000 })).toBe(
    "The org has used 12,750 of its 15,000 API calls of the last 24 hours. Studio's reads count too.",
  );
});
