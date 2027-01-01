import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import type { Entry } from "../../src/messages";
import { createColumns } from "../../src/rows";

const entry = (
  attributes: Readonly<Record<string, readonly string[]>>,
  withheld: readonly string[] = [],
  dn = "cn=a",
): Entry => ({
  dn,
  attributes: Object.entries(attributes).map(([name, values]) => ({ name, values: values.map((v) => Buffer.from(v)) })),
  withheld,
  weight: 1,
});

/** The columns and the rows of `entries`, which come one by one. */
function table(asked: readonly string[], ...entries: readonly Entry[]) {
  const columns = createColumns(asked);
  const names = columns.fixed.map(({ name }) => name);
  const rows = entries.map((each) => {
    names.push(...columns.add([each]).map(({ name }) => name));
    return columns.cells(each);
  });
  return { names, rows, notices: columns.notices() };
}

describe("the columns", () => {
  test("are the name, then what was asked for, then what the entries bring", () => {
    const { names, rows } = table(["sn", "cn"], entry({ cn: ["a"], mail: ["m"] }), entry({ uid: ["u"] }));
    expect(names).toEqual(["dn", "sn", "cn", "mail", "uid"]);
    expect(rows).toEqual([
      ["cn=a", undefined, "a", "m"],
      ["cn=a", undefined, undefined, undefined, "u"],
    ]);
  });

  test("are the attributes alone where a list has words of another kind", () => {
    expect(table(["*", "+", "1.1", "@person", "cn"]).names).toEqual(["dn", "cn"]);
  });

  test("are found without case, and one with an option is its own", () => {
    const { names, rows } = table(["CN"], entry({ cn: ["a"], "cn;lang-tr": ["b"] }), entry({ Cn: ["c"] }));
    expect(names).toEqual(["dn", "CN", "cn;lang-tr"]);
    expect(rows[1]?.[1]).toBe("c");
  });

  test("keep an attribute called dn, or as a member of every object, beside the name", () => {
    const { names, rows } = table([], entry({ dn: ["x"], constructor: ["y"], toString: ["z"] }));
    expect(names).toEqual(["dn", "dn (2)", "constructor", "toString"]);
    expect(rows[0]).toEqual(["cn=a", "x", "y", "z"]);
    expect(table([], entry(JSON.parse('{"__proto__":["p"]}'))).rows[0]).toEqual(["cn=a", "p"]);
  });

  test("have a second one beside a time", () => {
    const { names, rows } = table(
      ["whenCreated"],
      entry({ whenCreated: ["20270101123456.0Z"] }),
      entry({ whenCreated: ["soon"], pwdLastSet: ["0"] }),
    );
    expect(names).toEqual(["dn", "whenCreated", "whenCreated (time)", "pwdLastSet", "pwdLastSet (time)"]);
    expect(rows[0]?.slice(1)).toEqual(["20270101123456.0Z", "2027-01-01T12:34:56.000Z"]);
    expect(rows[1]?.slice(1)).toEqual(["soon", undefined, "0", undefined]);
  });

  test("end at 1,000, and the attributes beyond are named", () => {
    const many = (count: number) =>
      entry(Object.fromEntries(Array.from({ length: count }, (_, at) => [`a${at}`, ["v"]])));
    const full = table([], many(BOUNDS.columns - 1));
    expect(full.names).toHaveLength(1_000);
    expect(full.notices).toEqual([]);
    const over = table([], many(BOUNDS.columns + 11));
    expect(over.names).toHaveLength(1_000);
    expect(over.rows[0]).toHaveLength(1_000);
    expect(over.notices).toEqual([
      "A result shows at most 1,000 columns. These attributes were left out: a999, a1000, a1001, a1002, a1003, a1004, a1005, a1006, a1007, a1008 and 2 more.",
    ]);
  });
});

describe("what is said of the rows", () => {
  // Security: what was let go is named in the words of the package's table, and not in a server's.
  test("names the attributes with password data that came", () => {
    const { notices, names } = table(
      [],
      entry({ cn: ["a"] }, ["USERPASSWORD", "my<b>secret"]),
      entry({}, ["userpassword;x"]),
    );
    expect(notices).toEqual(["Attributes with password data were left out: userPassword, others."]);
    expect(names).toEqual(["dn", "cn"]);
  });

  test("names a cell that is cut, and a value a server gives in parts", () => {
    const long = "x".repeat(BOUNDS.cellBytes);
    const { names, rows, notices } = table(
      ["member"],
      entry({ note: [long, "y"], member: [], "member;range=0-1499": ["cn=b"] }),
    );
    expect(names).toEqual(["dn", "member", "note"]);
    expect(rows[0]?.[1]).toBe("cn=b");
    expect(notices).toEqual([
      "note: not all values are shown.",
      "member holds more values than the server gives at once. Ask for member;range=1500-* behind a filter.",
    ]);
  });

  test("says nothing of the last part, which has no end", () => {
    const { names, notices } = table(["member;range=1500-*"], entry({ "member;range=1500-*": ["cn=c"] }));
    expect(names).toEqual(["dn", "member;range=1500-*"]);
    expect(notices).toEqual([]);
  });
});
