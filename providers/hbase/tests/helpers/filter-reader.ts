/**
 * Reads the filters of a scan as the server does, for the double: a name with its values, joined with AND and OR, of
 * which AND binds closer, and parentheses. A filter the package does not form is an error.
 */
export interface KeyOf {
  readonly row: Buffer;
  readonly family: Buffer;
  readonly qualifier: Buffer;
}

/** What is left of a cell: undefined for nothing, "end" for the end of the scan. */
export type Verdict = "pass" | "skip" | "end";
type Test = (cell: KeyOf) => Verdict;

export interface ReadFilter {
  readonly test: Test;
  /** Whether the values are left out. */
  readonly namesAlone: boolean;
}

const OPERATORS: Readonly<Record<string, (order: number) => boolean>> = {
  "<": (order) => order < 0,
  "=": (order) => order === 0,
  ">=": (order) => order >= 0,
  ">": (order) => order > 0,
};
const verdict = (holds: boolean): Verdict => (holds ? "pass" : "skip");

export function readFilter(bytes: Buffer): ReadFilter {
  const text = bytes.toString("latin1");
  let at = 0;
  let namesAlone = false;
  const fail = (): never => {
    throw new Error(`the double cannot read the filter ${JSON.stringify(text)} at ${at}`);
  };
  const takes = (word: string): boolean => {
    const is = text.startsWith(word, at);
    if (is) at += word.length;
    return is;
  };
  const takesQuoted = (): Buffer => {
    if (!takes("'")) fail();
    let value = "";
    for (;;) {
      const end = text.indexOf("'", at);
      if (end === -1) return fail();
      value += text.slice(at, end);
      at = end + 1;
      if (!takes("'")) return Buffer.from(value, "latin1");
      value += "'";
    }
  };
  const takesBinary = (): Buffer => {
    const value = takesQuoted();
    if (value.subarray(0, 7).toString("latin1") !== "binary:") fail();
    return value.subarray(7);
  };
  const compared = (part: keyof KeyOf): Test => {
    const operator = [">=", "<", "=", ">"].find(takes) ?? fail();
    if (!takes(",")) fail();
    const value = takesBinary();
    return (cell) => verdict((OPERATORS[operator] as (order: number) => boolean)(Buffer.compare(cell[part], value)));
  };
  const named: Readonly<Record<string, () => Test>> = {
    "RowFilter(": () => compared("row"),
    "FamilyFilter(": () => compared("family"),
    "QualifierFilter(": () => compared("qualifier"),
    "PrefixFilter(": () => {
      const prefix = takesQuoted();
      let isOver = false;
      return ({ row, family }) => {
        // A shorter row is held against the prefix with what is stored behind it, the length of its family's name first.
        const stored = Buffer.concat([row, Buffer.from([family.length]), family]);
        isOver ||= Buffer.compare(stored.subarray(0, prefix.length), prefix) > 0;
        return verdict(!isOver && row.subarray(0, prefix.length).equals(prefix));
      };
    },
    "InclusiveStopFilter(": () => {
      const last = takesQuoted();
      return ({ row }) => (Buffer.compare(row, last) > 0 ? "end" : "pass");
    },
    "KeyOnlyFilter(": () => {
      namesAlone = true;
      return () => "pass";
    },
  };
  const term = (): Test => {
    if (takes("(")) {
      const inner = either();
      return takes(")") ? inner : fail();
    }
    const name = Object.keys(named).find(takes) ?? fail();
    const test = (named[name] as () => Test)();
    return takes(")") ? test : fail();
  };
  const both = (): Test => {
    const tests = [term()];
    while (takes(" AND ")) tests.push(term());
    return (cell) => {
      const verdicts = tests.map((test) => test(cell));
      return verdicts.includes("end") ? "end" : verdict(!verdicts.includes("skip"));
    };
  };
  function either(): Test {
    const tests = [both()];
    while (takes(" OR ")) tests.push(both());
    if (tests.length === 1) return tests[0] as Test;
    return (cell) => verdict(tests.some((test) => test(cell) === "pass"));
  }
  const test = either();
  if (at !== text.length) fail();
  return { test, namesAlone };
}
