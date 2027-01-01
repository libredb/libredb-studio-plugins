import { describe, expect, test } from "bun:test";
import { escapeValue, NotAName, parseDn, sameName, writeDn } from "../../src/dn";

const read = (text: string): readonly (readonly (readonly [string, string])[])[] =>
  parseDn(text).map((name) => name.map(({ type, value }) => [type, value.toString("utf8")] as const));

describe("a name", () => {
  test.each([
    ["uid=a,ou=People,dc=x", [["uid", "a"]], 3],
    ["cn=Smith\\, Ada,dc=x", [["cn", "Smith, Ada"]], 2],
    ["cn=Smith\\2C Ada,dc=x", [["cn", "Smith, Ada"]], 2],
    ["cn=L\\C3\\BCdde", [["cn", "Lüdde"]], 1],
    [
      "cn=a+sn=b,dc=x",
      [
        ["cn", "a"],
        ["sn", "b"],
      ],
      2,
    ],
    ["cn = a b , dc=x", [["cn", "a b"]], 2],
    ["cn=\\ a\\ ,dc=x", [["cn", " a "]], 2],
    ["cn=a;dc=x", [["cn", "a"]], 2],
    ["cn=\\#1", [["cn", "#1"]], 1],
    ["cn=,dc=x", [["cn", ""]], 2],
    ["2.5.4.3=a", [["2.5.4.3", "a"]], 1],
    ["cn=#0402 6869".replace(" ", ""), [["cn", "hi"]], 1],
    ["cn=日本\\/東", [["cn", "日本/東"]], 1],
  ] as const)("%s is read", (text, first, count) => {
    const names = read(text);
    expect(names).toHaveLength(count);
    expect(names[0]).toEqual(first as never);
  });

  test("of nothing has no part", () => {
    expect(parseDn("")).toEqual([]);
  });

  test.each([
    ["people", 0],
    ["ou=people,example", 10],
    ["cn=a,,dc=x", 5],
    ["cn=a,", 5],
    ["cn=a\\", 4],
    ["cn=#zz", 3],
    ['cn="a, b"', 3],
    ["=a", 0],
  ])("%s is none, at its place", (text, at) => {
    const refused = (() => {
      try {
        parseDn(text);
      } catch (error) {
        return error;
      }
    })();
    expect(refused).toBeInstanceOf(NotAName);
    expect((refused as NotAName).at).toBe(at);
  });
});

describe("a name that is written", () => {
  test.each([
    ["Smith, Ada", "Smith\\, Ada"],
    [" lead", "\\ lead"],
    ["trail ", "trail\\ "],
    [" ", "\\ "],
    ["#1", "\\#1"],
    ["a/b", "a\\2fb"],
    ['a"b+c;d<e>f=g\\h', 'a\\"b\\+c\\;d\\<e\\>f\\=g\\\\h'],
    ["back\\ ", "back\\\\\\ "],
    ["a\nb\0c", "a\\0ab\\00c"],
    ["Lüdde", "Lüdde"],
    ["it's", "it's"],
  ])("%j stands as %s", (value, written) => {
    expect(escapeValue(Buffer.from(value))).toBe(written);
    expect(read(`cn=${written},dc=x`)[0]).toEqual([["cn", value]]);
  });

  test("has its bytes where they are no text", () => {
    expect(escapeValue(Buffer.from([0xff, 0x2f]))).toBe("\\ff\\2f");
  });

  test("is read again as it was, and holds no slash, over 2,000 random ones", () => {
    const signs = [..."abc ,+\"\\<>;=#/'\n\0üß日\u{1f600}-."];
    let seed = 1;
    const next = (most: number): number => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % most;
    };
    for (let round = 0; round < 2_000; round += 1) {
      const names = Array.from({ length: 1 + next(3) }, () =>
        Array.from({ length: 1 + next(2) }, () => ({
          type: "cn",
          value: Buffer.from(Array.from({ length: next(7) }, () => signs[next(signs.length)]).join("")),
        })),
      );
      const written = writeDn(names);
      expect(written).not.toContain("/");
      expect(parseDn(written)).toEqual(names);
    }
  });

  test("is the same name whatever its capitals and its spelling", () => {
    expect(sameName(parseDn("OU=People , DC=x"), parseDn("ou=people,dc=X"))).toBeTrue();
    expect(sameName(parseDn("ou=people,dc=x"), parseDn("dc=x"))).toBeFalse();
    expect(sameName(parseDn("ou=pe\\6fple"), parseDn("ou=people"))).toBeTrue();
  });
});

test("64 KB of a name are read in a moment", () => {
  for (const part of [" ", "\\ ", "\\2C", "a ", ",", "cn=a,", "+", "#00"]) {
    const started = performance.now();
    try {
      parseDn(`cn=${part.repeat(65_536 / part.length)}`);
    } catch (error) {
      expect(error).toBeInstanceOf(NotAName);
    }
    expect(performance.now() - started).toBeLessThan(500);
  }
});
