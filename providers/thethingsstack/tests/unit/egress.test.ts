/** Every socket dials through the call's egress service, and an open without one is refused. */
import { expect, test } from "bun:test";
import { NO_EGRESS_SERVICE, requireEgress } from "../../src/egress";
import { ThethingsstackError } from "../../src/errors";
import { passThroughEgress } from "../helpers/egress";

test("a call without the egress service dials nothing", () => {
  const egress = passThroughEgress();
  expect(requireEgress(egress)).toBe(egress);
  expect(() => requireEgress(undefined)).toThrow(new ThethingsstackError("config", NO_EGRESS_SERVICE));
});
