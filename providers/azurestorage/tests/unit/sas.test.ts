/** A SAS: what of it is sent, what is read of it, and what is refused before anything is sent. */
import { describe, expect, test } from "bun:test";
import { AZURE_REQUESTS } from "../../src/requests";
import { readSas, SAS_PARAMETERS } from "../../src/sas";
import { SAS, SIGNATURE } from "../helpers/credentials";

const sig = encodeURIComponent(SIGNATURE);
const TABLE = { kind: "table", name: "orders" } as const;
const CONTAINER = { kind: "container", name: "reports" } as const;

describe("what is sent", () => {
  test("is each parameter decoded once and encoded again, in its order", () => {
    expect(SIGNATURE).toContain("+");
    const expected = `sv=2021-12-02&ss=bqt&srt=sco&sp=rl&se=2099-01-01T00%3A00%3A00Z&spr=https%2Chttp&sig=${sig}`;
    expect(readSas(SAS, undefined).query).toBe(expected);
    expect(readSas(`?${SAS}`, undefined).query).toBe(expected);
    const small = sig.replaceAll(/%../g, (escape) => escape.toLowerCase());
    expect(readSas(SAS.replace(sig, small), undefined)).toMatchObject({ query: expected, signature: SIGNATURE });
    // A signature somebody decoded keeps its plus signs, which are no blanks here.
    expect(readSas(SAS.replace(sig, SIGNATURE), undefined).query).toBe(expected);
  });
});

test("what it says of itself is read where it says it", () => {
  expect(readSas(SAS.replace("sp=rl", "sp=rwl&st=2026-01-01T00:00:00Z"), undefined)).toMatchObject({
    permissions: "rwl",
    starts: Date.UTC(2026, 0, 1),
    ends: Date.UTC(2099, 0, 1),
    ofKeyRange: false,
  });
  const policy = readSas(`sv=2021-12-02&sr=c&si=readers&sig=${sig}`, CONTAINER);
  expect([policy.permissions, policy.starts, policy.ends]).toEqual([undefined, undefined, undefined]);
  expect(readSas(`sv=2021-12-02&tn=Orders&sp=r&se=soon&spk=a&epk=b&sig=${sig}`, TABLE)).toMatchObject({
    ends: undefined,
    ofKeyRange: true,
  });
});

describe("what is refused", () => {
  const ONE =
    "This SAS is for one container, table or queue. Name it under Only this resource, such as containers/reports.";
  test.each([
    ["no signature", "sv=2021-12-02&ss=b", "This is no SAS token: it holds no sig."],
    ["another text", "hello", "This is no SAS token: it holds no sig."],
    [
      "another parameter",
      `${SAS}&comp=list`,
      "The SAS holds the parameter comp, which this connection does not send. Make one without it.",
    ],
    [
      "a parameter twice",
      `${SAS}&sp=rwdl`,
      "The SAS holds the parameter sp twice, which this connection does not send. Make one without it.",
    ],
    [
      "a parameter of other signs",
      `${SAS}&a%0Ab=1`,
      "The SAS holds a parameter which this connection does not send. Make one without it.",
    ],
    [
      "a part that is no name and value",
      `${SAS}&`,
      "The SAS holds a parameter which this connection does not send. Make one without it.",
    ],
    [
      "half an escape",
      SAS.replace("sp=rl", "sp=%2"),
      "The SAS is not written as one: it holds a % that begins no escape.",
    ],
    ["one resource and no name of it", `sv=2021-12-02&sr=c&sp=r&sig=${sig}`, ONE],
    ["one table and no name of it", `sv=2021-12-02&tn=orders&sp=r&sig=${sig}`, ONE],
  ])("%s", (_what, text, sentence) => {
    const refused = () => readSas(text, undefined);
    expect(refused).toThrow(`${sentence} Nothing was sent.`);
    expect(refused).not.toThrow(sig);
  });

  test.each(["b", "d", "bs", "bv", "s", "f"])("a resource narrower than a container: sr=%s", (sr) => {
    expect(() => readSas(`sv=2021-12-02&sr=${sr}&sp=r&sig=${sig}`, CONTAINER)).toThrow(
      "This SAS reaches one blob or directory. Use one for a container, or for the account. Nothing was sent.",
    );
  });

  test("a table other than the one it is for, whose letters' case does not count", () => {
    const sas = `sv=2021-12-02&tn=ORDERS&sp=r&sig=${sig}`;
    expect(readSas(sas, TABLE).query).toStartWith("sv=2021-12-02&tn=ORDERS");
    for (const only of [{ kind: "table", name: "others" } as const, CONTAINER]) {
      expect(() => readSas(sas, only)).toThrow("This SAS is for the table ORDERS. Nothing was sent.");
    }
  });
});

test("no parameter of a SAS is one a request of the package has", () => {
  const own = Object.values(AZURE_REQUESTS).flatMap(({ query }) => query);
  expect(own.length).toBeGreaterThan(20);
  expect(own.filter((name) => SAS_PARAMETERS.has(name))).toEqual([]);
});
