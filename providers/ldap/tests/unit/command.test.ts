import { describe, expect, test } from "bun:test";
import { BOUNDS } from "../../src/bounds";
import { OPTIONS, readCommand } from "../../src/command";
import { LdapError } from "../../src/errors";
import { EVERY_ENTRY, readFilter } from "../../src/filter";

function refusal(text: string): { readonly message: string; readonly position: number | undefined } {
  try {
    readCommand(text);
  } catch (error) {
    if (!(error instanceof LdapError)) throw error;
    expect(error.kind).toBe("refused-before-send");
    expect(error.message).toEndWith("Nothing was sent.");
    return { message: error.message, position: error.facts.position };
  }
  throw new Error(`${text} was read`);
}

describe("a command", () => {
  test("alone asks for every entry with every attribute", () => {
    expect(readCommand("ldapsearch")).toEqual({
      base: undefined,
      scope: "sub",
      filter: EVERY_ENTRY,
      attributes: [],
      most: undefined,
      seconds: undefined,
      showsReferrals: false,
    });
  });

  test("names a base, a scope, its limits, a filter and attributes", () => {
    const text = `ldapsearch -b 'ou=people,dc=example,dc=test' -s one -z 10 -l 5 -M '(cn=A*)' cn mail`;
    expect(readCommand(text)).toEqual({
      base: "ou=people,dc=example,dc=test",
      scope: "one",
      filter: readFilter("(cn=A*)"),
      attributes: ["cn", "mail"],
      most: 10,
      seconds: 5,
      showsReferrals: true,
    });
  });

  test("may be one that was pasted from a shell, over several lines", () => {
    const text = `ldapsearch -x -LLL -o ldif-wrap=no -E pr=100/noprompt -a never -P3 \\\n  -bdc=x -sbase \\\n  "objectClass=*" '*' + # all of it`;
    expect(readCommand(text)).toMatchObject({ base: "dc=x", scope: "base", attributes: ["*", "+"] });
    expect(readCommand("ldapsearch -xLLLb dc=x").base).toBe("dc=x");
    expect(readCommand("ldapsearch -b dc=x -- cn=a").filter).toEqual(readFilter("(cn=a)"));
  });

  test("takes a first word as a filter where it has a parenthesis or an equals sign, and else as an attribute", () => {
    expect(readCommand("ldapsearch cn=a sn")).toMatchObject({ filter: readFilter("(cn=a)"), attributes: ["sn"] });
    expect(readCommand("ldapsearch cn sn")).toMatchObject({ filter: EVERY_ENTRY, attributes: ["cn", "sn"] });
    expect(refusal("ldapsearch '(cn)'").message).toContain("The filter cannot be sent");
  });

  test.each(["*", "+", "1.1", "@person", "cn", "cn;lang-tr", "member;range=0-1499", "member;range=1500-*", "a-b"])(
    "takes the attribute %s",
    (word) => {
      expect(readCommand(`ldapsearch '(cn=a)' '${word}'`).attributes).toEqual([word]);
    },
  );

  test("names each attribute once, whatever its capitals", () => {
    expect(readCommand("ldapsearch cn CN sn").attributes).toEqual(["cn", "sn"]);
  });

  test.each(["none", "max", "0"])("takes %s for no limit", (word) => {
    expect(readCommand(`ldapsearch -z ${word} -l ${word}`)).toMatchObject({ most: undefined, seconds: undefined });
  });

  test("reads the server's own entry with an empty base and -s base alone", () => {
    expect(readCommand("ldapsearch -b '' -s base").base).toBe("");
    for (const text of ["ldapsearch -b ''", "ldapsearch -b '' -s one", "ldapsearch -b ' ' -s sub"]) {
      expect(refusal(text).message).toBe(
        "An empty base is the server's own entry. Read it with -s base. Nothing was sent.",
      );
    }
  });
});

describe("every option of the tool", () => {
  // The letters its usage names.
  const LETTERS = [..."aAbcEfFlLMPsStTuzdDeHInNoOQRUvVwWxXyY"];
  const READ = "bszlM";
  const WITHOUT_EFFECT: Readonly<Record<string, string>> = {
    a: "never",
    e: "!pr=1",
    E: "pr=100/noprompt",
    o: "ldif_wrap=no",
    P: "3",
    L: "",
    Q: "",
    v: "",
    x: "",
  };

  test.each(LETTERS)("-%s is read, without effect or refused by its letter", (letter) => {
    expect(OPTIONS.has(letter)).toBeTrue();
    if (READ.includes(letter)) return;
    const value = WITHOUT_EFFECT[letter];
    if (value !== undefined) {
      expect(readCommand(`ldapsearch -${letter} ${value}`)).toEqual(readCommand("ldapsearch"));
      if (value !== "") expect(refusal(`ldapsearch -${letter} another`).message).toContain(`-${letter}`);
      return;
    }
    expect(refusal(`ldapsearch -${letter} word`).message).toContain(`-${letter}`);
  });

  test("another letter, and a word behind two hyphens, are refused", () => {
    expect(refusal("ldapsearch -k").message).toStartWith("ldapsearch takes no -k here.");
    expect(refusal("ldapsearch --help").message).toStartWith("ldapsearch takes no option that begins with --");
  });

  // Security: the word behind -w is a password, which no sentence repeats.
  test("of the address and the sign-in is refused without the word behind it", () => {
    for (const option of ["-w", "-D", "-H", "-y", "-X", "-U", "-R", "-h", "-p"]) {
      for (const text of [`${option} hunter22`, `${option}hunter22`, `-x${option.slice(1)} 'hunter22'`]) {
        const { message } = refusal(`ldapsearch ${text}`);
        expect(message).toBe(`The address and the sign-in are the connection's. Take ${option} out. Nothing was sent.`);
      }
    }
  });
});

describe("a refusal", () => {
  test.each([
    ["", "Write one line of ldapsearch", undefined],
    ["ldapmodify", "This editor takes ldapsearch alone.", 1],
    ["SELECT 1", "This editor takes ldapsearch alone.", 1],
    ["ldapsearch -b", "-b needs a value.", 12],
    ["ldapsearch -b dc=x -b dc=y", "-b is written twice.", 20],
    ["ldapsearch -b people", "-b is no DN at character 1.", 15],
    ["ldapsearch -b 'ou=a,b'", "-b is no DN at character 6.", 21],
    ["ldapsearch -s children", "-s takes base, one or sub.", 15],
    ["ldapsearch -z -5", "-z takes 1 to 1,000,000 entries.", 15],
    ["ldapsearch -z 1000001", "-z takes 1 to 1,000,000 entries.", 15],
    ["ldapsearch -l 61", "-l takes 1 to 60 seconds.", 15],
    ["ldapsearch '(cn=a)' -s one", "Options stand before the filter.", 21],
    ["ldapsearch '(cn=a)' 2.5.4.3", "Write the attribute by its name.", 21],
    ["ldapsearch '(cn=a)' 'c n'", "Behind the filter stand names of attributes", 22],
    ["ldapsearch -b dc=x \\\n  '(cn=a'", "The filter cannot be sent, at character 6.", 30],
    ["ldapsearch cn=a | sort", "", undefined],
    ["ldapsearch cn=$USER", "", undefined],
    ["ldapsearch 'cn=a", "", undefined],
  ])("%j", (text, sentence, position) => {
    const refused = refusal(text);
    expect(refused.message).toContain(sentence);
    expect(refused.position).toBe(position);
  });

  // Security: no closed attribute is asked for by a command, in the list or in the filter.
  test.each(["userPassword", "USERPASSWORD", "userPassword;lang-tr", "unicodePwd", "ms-Mcs-AdmPwd", "my-secret"])(
    "%s is asked for nowhere",
    (name) => {
      const sentence = /holds password data, which is not read here\. Nothing was sent\.$/;
      expect(refusal(`ldapsearch '(cn=a)' '${name}'`).message).toMatch(sentence);
      expect(refusal(`ldapsearch '${name}'`).message).toMatch(sentence);
      expect(refusal(`ldapsearch '(&(cn=a)(!(${name}=b)))'`).message).toMatch(sentence);
      expect(refusal(`ldapsearch '(cn=a)' 2.5.4.35`).message).toContain("Write the attribute by its name.");
    },
  );

  test("shows a sign that is drawn as nothing by its number", () => {
    expect(refusal("ldapsearch -\u202e").message).toContain("\\u202e");
  });
});

test("a command of 65,536 bytes is read, and one byte more is not", () => {
  const text = (bytes: number): string => `ldapsearch${" ".repeat(bytes - 10)}`;
  expect(readCommand(text(BOUNDS.commandBytes)).scope).toBe("sub");
  expect(refusal(text(BOUNDS.commandBytes + 1)).message).toContain("65,536 bytes");
  const names = (count: number): string => Array.from({ length: count }, (_, at) => `a${at}`).join(" ");
  expect(readCommand(`ldapsearch ${names(1_000)}`).attributes).toHaveLength(1_000);
  expect(refusal(`ldapsearch ${names(1_001)}`).message).toContain("at most 1,000 attributes");
});
