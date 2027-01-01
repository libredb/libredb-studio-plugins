/** Filters against the examples of RFC 4515, the place of each refusal, and that no form asks for a closed attribute. */
import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { beginsWith, EVERY_ENTRY, equals, NotAFilter, readFilter } from "../../src/filter";
import { type Part, partsOf } from "../helpers/ldap-server";

const WORDS: Readonly<Record<number, string>> = { 0xa0: "&", 0xa1: "|", 0xa2: "!" };
const SIGNS: Readonly<Record<number, string>> = { 0xa3: "=", 0xa5: ">=", 0xa6: "<=", 0xa8: "~=" };
const value = (bytes: Buffer): string =>
  bytes
    .toString("latin1")
    .replace(/[\\()*\0-\x1f\x80-\xff]/g, (sign) => `\\${sign.charCodeAt(0).toString(16).padStart(2, "0")}`);

/** The filter a part holds, written again by a reader of the tests' own. */
function written({ tag, body }: Part): string {
  if (tag === 0x87) return `(${body.toString()}=*)`;
  const parts = partsOf(body);
  if (WORDS[tag] !== undefined) return `(${WORDS[tag]}${parts.map(written).join("")})`;
  if (tag === 0xa9) {
    const of = (wanted: number): Buffer | undefined => parts.find((part) => part.tag === wanted)?.body;
    const rule = of(0x81);
    return `(${of(0x82)}${of(0x84) === undefined ? "" : ":dn"}${rule === undefined ? "" : `:${rule}`}:=${value(of(0x83) as Buffer)})`;
  }
  const [name, held] = parts as [Part, Part];
  if (tag !== 0xa4) return `(${name.body}${SIGNS[tag]}${value(held.body)})`;
  const pieces = partsOf(held.body);
  const text = pieces.map((piece) => `${piece.tag === 0x80 ? "" : "*"}${value(piece.body)}`).join("");
  return `(${name.body}=${text}${pieces.at(-1)?.tag === 0x82 ? "" : "*"})`;
}
const again = (text: string): string => written(partsOf(readFilter(text).bytes)[0] as Part);

function refusal(text: string): { readonly at: number; readonly message: string } {
  try {
    readFilter(text);
  } catch (error) {
    if (error instanceof NotAFilter) return { at: error.at, message: error.message };
    throw error;
  }
  throw new Error(`${text} was read`);
}

describe("a filter", () => {
  test.each([
    "(cn=Babs Jensen)",
    "(!(cn=Tim Howes))",
    "(&(objectClass=Person)(|(sn=Jensen)(cn=Babs J*)))",
    "(o=univ*of*mich*)",
    "(seeAlso=)",
    "(cn:caseExactMatch:=Fred Flintstone)",
    "(cn:=Betty Rubble)",
    "(sn:dn:2.4.6.8.10:=Barney Rubble)",
    "(o:dn:=Ace Industry)",
    "(o=Parens R Us \\28for all your parenthetical needs\\29)",
    "(cn=*\\2a*)",
    "(filename=C:\\5cMyFile)",
    "(bin=\\00\\00\\00\\04)",
    "(sn=Lu\\c4\\8di\\c4\\87)",
    "(uidNumber>=1000)",
    "(uidNumber<=1000)",
    "(cn~=babs)",
    "(mail=*)",
    "(cn=*a)",
    "(cn=a*b*c)",
    "(cn;lang-tr=a)",
    "(description=a=b)",
  ])("%s is sent as it is written", (text) => {
    expect(again(text)).toBe(text);
  });

  test("may leave out the outer parentheses and hold blanks between its parts", () => {
    expect(again("cn=a*")).toBe("(cn=a*)");
    expect(again("&(cn=a)(sn=b)")).toBe("(&(cn=a)(sn=b))");
    expect(again("  (& (cn=a)\n  (sn=b) )  ")).toBe("(&(cn=a)(sn=b))");
  });

  test("names the attributes it asks for, and those of them it asks for a part of", () => {
    expect(readFilter("(&(cn=a*)(!(mail;lang-tr=b))(uid=*)(sn:=c))")).toMatchObject({
      attributes: ["cn", "mail", "uid", "sn"],
      inParts: ["cn"],
    });
    expect(EVERY_ENTRY.attributes).toEqual([]);
  });

  test("of the package's own is as one that is written", () => {
    expect(equals("objectClass", "a(b")).toEqual(readFilter("(objectClass=a\\28b)").bytes);
    expect(beginsWith("uid", Buffer.from("ab"))).toEqual(readFilter("(uid=ab*)").bytes);
    expect(EVERY_ENTRY.bytes).toEqual(readFilter("(objectClass=*)").bytes);
  });
});

describe("a refusal names its place", () => {
  test.each([
    ["(cn=a", 5, "Here a ) is missing."],
    ["(cn=a))", 6, "Something stands behind the end of the filter."],
    ["(cn=a)(sn=b)", 6, "Something stands behind the end of the filter."],
    ["(cn)", 1, "Here an attribute stands"],
    ["(=a)", 1, "Here an attribute stands"],
    ["(c n=a)", 1, "Here an attribute stands"],
    ["(cn=a(b))", 5, "Inside of a value a parenthesis is written"],
    ["(cn=a\\zz)", 5, "two hexadecimal digits"],
    ["(cn=a\\2)", 5, "two hexadecimal digits"],
    ["(uid>=a*)", 7, "A star stands for any text only behind = alone."],
    ["(cn=**)", 4, "Write one star alone"],
    ["(&)", 1, "An empty & or |"],
    ["(|)", 1, "An empty & or |"],
    ["(!)", 1, "Behind ! stands one filter"],
    ["(!(cn=a)(sn=b))", 8, "Here a ) is missing."],
    ["(cn:a=b)", 3, "Behind the attribute stands :=."],
    ["(cn:a:b:=c)", 3, "stand dn and one matching rule at most"],
    ["cn=a)", 5, "Something stands behind the end"],
  ])("%s", (text, at, sentence) => {
    const refused = refusal(text);
    expect(refused.message).toContain(sentence);
    expect(refused.at).toBe(at);
  });
});

// Security: no filter compares with a value that is closed, whatever its form and its depth.
describe("a closed attribute", () => {
  const deep = (item: string): readonly string[] => [
    item,
    `(!${item})`,
    `(&(cn=a)${item})`,
    `(|${item}(cn=a))`,
    `(&(cn=a)(|(sn=b)(!(&(uid=c)${item}))))`,
  ];
  const forms = (name: string): readonly string[] => [
    `(${name}=a)`,
    `(${name}=a*)`,
    `(${name}=*)`,
    `(${name}>=a)`,
    `(${name}<=a)`,
    `(${name}~=a)`,
    `(${name}:=a)`,
    `(${name}:dn:=a)`,
    `(${name}:octetStringMatch:=a)`,
    `(${name};lang-tr=a)`,
  ];

  test.each(["userPassword", "USERPASSWORD", "unicodePwd", "olcRootPW", "my-app-secret"])("%s is refused", (name) => {
    for (const text of forms(name).flatMap(deep)) {
      expect(refusal(text).message).toMatch(/^\S+ holds password data, which is not read here\.$/);
    }
  });

  test("is refused by its number as every attribute is, and so is an item without one", () => {
    for (const text of ["(2.5.4.35=a)", "(OID.2.5.4.35=a)", "(2.5.4.35;x=a)", "(2.5.4.3:=a)"].flatMap(deep)) {
      expect(refusal(text).message).toBe("Write the attribute by its name.");
    }
    for (const text of ["(:octetStringMatch:=a)", "(:dn:2.5.13.17:=a)", "(:=a)"].flatMap(deep)) {
      expect(refusal(text).message).toBe("An item names its attribute before the first colon.");
    }
  });

  test("is not written in a form that is read as another name", () => {
    for (const text of ["(userPassword =a)", "( userPassword=a)", "(user\\50assword=a)", "(cn;userPassword\n=a)"]) {
      expect(() => readFilter(text)).toThrow(NotAFilter);
    }
  });
});

describe("the bounds", () => {
  const nested = (depth: number): string => `${"(!".repeat(depth - 1)}(cn=a)${")".repeat(depth - 1)}`;
  const wide = (count: number): string => `(|${"(cn=a)".repeat(count)})`;

  test("a depth of 64 and 1,000 items are taken, and one more is not", () => {
    expect(readFilter(nested(BOUNDS.filterDepth)).bytes.length).toBeGreaterThan(64);
    expect(refusal(nested(BOUNDS.filterDepth + 1)).message).toContain("more than 64 deep");
    expect(readFilter(wide(BOUNDS.filterItems)).bytes.length).toBeGreaterThan(1_000);
    expect(refusal(wide(BOUNDS.filterItems + 1)).message).toContain("more than 1,000 items");
  });

  test("64 KB of any part are read in a moment", () => {
    for (const part of ["(", "(&", "(cn=a)", "*", "a*", "\\2a", ":", "=", ";a", " ", ")"]) {
      for (const lead of ["", "(cn=", "(|"]) {
        const started = performance.now();
        try {
          readFilter(lead + part.repeat(65_536 / part.length));
        } catch (error) {
          expect(error).toBeInstanceOf(NotAFilter);
        }
        expect(performance.now() - started).toBeLessThan(500);
      }
    }
  });
});
