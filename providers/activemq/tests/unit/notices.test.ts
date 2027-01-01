/** The sentences beside a result, in their forms for one and for several. */
import { expect, test } from "bun:test";
import * as notices from "../../src/notices";

test.each([
  [
    notices.unreadable([7]),
    "The broker did not write message 7, one of whose properties is not a number, so its position alone is shown.",
  ],
  [
    notices.unreadable([7, 9]),
    "The broker did not write messages 7 and 9, one of whose properties is not a number, so their positions alone are shown.",
  ],
  [
    notices.unreadable([1, 2, 3]),
    "The broker did not write messages 1, 2 and 3, one of whose properties is not a number, so their positions alone are shown.",
  ],
  [notices.away(1_234, 0), "1,234 messages are out for delivery; Artemis does not show them."],
  [notices.away(0, 1), "1 message is scheduled for later; Artemis does not show it."],
  [notices.away(1, 1), "1 message is out for delivery and 1 is scheduled for later; Artemis does not show them."],
  [notices.away(1, 2), "1 message is out for delivery and 2 are scheduled for later; Artemis does not show them."],
  [notices.large(2), "2 messages are large, and Artemis does not show their body."],
  [notices.moreMatch(1), "The first message that matches is shown, and more match."],
  [notices.headShort(200, 1_000), "The queue counts 1,000 messages and the broker showed 200 of them."],
  [notices.hiddenTopics(1), "1 topic of the broker's own advisories is left out."],
  [notices.listCut(10_000, 12_345, "queues"), "The first 10,000 of 12,345 queues are shown."],
])("%s", (written, expected) => {
  expect(written).toBe(expected);
});
