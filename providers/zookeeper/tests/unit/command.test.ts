/** The editor's commands: every flag and order of them, and the reason of each refusal. */
import { describe, expect, test } from "bun:test";
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { type EditorCommand, readCommand, ZOOKEEPER_COMMANDS } from "../../src/command";

const TAKES =
  "It takes ls, get, stat, getAcl, getAllChildrenNumber, whoami, create, set, delete and setAcl. Nothing was sent.";
const OPEN = [{ permissions: 31, scheme: "world", id: "anyone" }];

function read(text: string): EditorCommand {
  const command = readCommand(text);
  if ("refusal" in command) throw new Error(command.refusal);
  return command;
}
const refusal = (text: string): string => {
  const command = readCommand(text);
  return "refusal" in command ? command.refusal : `read ${JSON.stringify(command)}`;
};

test("the table is ten commands, and says which of them write", () => {
  expect(Object.entries(ZOOKEEPER_COMMANDS).map(([name, { writes }]) => [name, writes])).toEqual([
    ["ls", false],
    ["get", false],
    ["stat", false],
    ["getAcl", false],
    ["getAllChildrenNumber", false],
    ["whoami", false],
    ["create", true],
    ["set", true],
    ["delete", true],
    ["setAcl", true],
  ]);
  expect(Object.isFrozen(ZOOKEEPER_COMMANDS)).toBe(true);
});

describe("a read", () => {
  test("is a command and a path", () => {
    expect(read("ls /")).toEqual({ name: "ls", path: "/", withData: false, writes: false });
    expect(read("ls --data -s /a")).toEqual({ name: "ls", path: "/a", withData: true, writes: false });
    for (const name of ["get", "getAcl"]) {
      expect(read(`${name} -s '/a b'`) as unknown).toEqual({ name, path: "/a b", writes: false });
    }
    for (const name of ["stat", "getAllChildrenNumber"]) {
      expect(read(`${name} /a`) as unknown).toEqual({ name, path: "/a", writes: false });
      expect(refusal(`${name} -s /a`)).toStartWith(`Write ${name} <path>.`);
    }
    expect(read("whoami")).toEqual({ name: "whoami", writes: false });
  });

  test("may stand between comments and on more than one line", () => {
    expect(read("# the root\n\n  ls \\\n  /\n# end\n")).toMatchObject({ name: "ls", path: "/" });
  });
});

describe("create", () => {
  const made = {
    name: "create",
    path: "/a",
    data: null,
    access: OPEN,
    openToAll: true,
    sequential: false,
    container: false,
    ttlMs: undefined,
    writes: true,
  } as const;

  test("takes data and a list, and tells no data and empty data apart", () => {
    expect(read("create /a")).toEqual(made);
    expect(read("create /a ''")).toEqual({ ...made, data: Buffer.alloc(0) });
    expect(read("create /a x auth::cdrwa")).toEqual({
      ...made,
      data: Buffer.from("x"),
      access: [{ permissions: 31, scheme: "auth", id: "" }],
      openToAll: false,
    });
    expect(read("create /a x world:anyone:cdrwa")).toMatchObject({ openToAll: false });
  });

  test("takes its flags in any order", () => {
    expect(read("create -s /a")).toEqual({ ...made, sequential: true });
    expect(read("create -c /a")).toEqual({ ...made, container: true });
    expect(read("create -t 1000 -s /a")).toEqual({ ...made, sequential: true, ttlMs: 1_000 });
    expect(read("create -b /a AAEC/w==")).toEqual({ ...made, data: Buffer.from([0, 1, 2, 255]) });
    expect(read("create -t 1099511627775 /a")).toMatchObject({ ttlMs: 1_099_511_627_775 });
  });

  test.each([
    ["create -c -s /a", "-c does not go with -s or -t."],
    ["create -c -t 5 /a", "-c does not go with -s or -t."],
    ["create -t 0 /a", "-t takes 1 to 1099511627775 milliseconds."],
    ["create -t 1099511627776 /a", "-t takes 1 to 1099511627775 milliseconds."],
    ["create -t -1 /a", "-t takes 1 to 1099511627775 milliseconds."],
    ["create -t 1e3 /a", "-t takes 1 to 1099511627775 milliseconds."],
    ["create -t", "-t needs a value."],
    ["create -b /a", "-b needs data behind the path."],
    ["create /a x super::cdrwa", "An access list takes the schemes world, auth, digest, ip, sasl and x509."],
    [
      "create -e /a",
      "An ephemeral node ends with the session that made it, so it would vanish when Studio closes the connection.",
    ],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(`${sentence} Nothing was sent.`);
  });
});

describe("a change", () => {
  test("is a set, a delete or a setAcl, of any version unless one is given", () => {
    expect(read("set /a x")).toEqual({ name: "set", path: "/a", data: Buffer.from("x"), version: -1, writes: true });
    expect(read("set -v 3 -s /a x")).toMatchObject({ version: 3 });
    expect(read("set -b /a eA==")).toMatchObject({ data: Buffer.from("x") });
    expect(read("delete /a")).toEqual({ name: "delete", path: "/a", version: -1, writes: true });
    expect(read("delete -v 2147483647 /a")).toMatchObject({ version: 2_147_483_647 });
    expect(read("setAcl -v 0 -s /a world:anyone:r")).toEqual({
      name: "setAcl",
      path: "/a",
      version: 0,
      access: [{ permissions: 1, scheme: "world", id: "anyone" }],
      writes: true,
    });
  });

  test("data may begin with - and hold lines, quotes and any character", () => {
    expect(read("set /a '-s'")).toMatchObject({ data: Buffer.from("-s") });
    expect(read("create /a '-e'")).toMatchObject({ data: Buffer.from("-e") });
    for (const data of ["-", "-5", "-5e"]) {
      expect(read(`set /a ${data}`)).toMatchObject({ data: Buffer.from(data) });
    }
    expect(read("set /a '-v 3'")).toMatchObject({ data: Buffer.from("-v 3") });
    expect(read("set /a '{\"a\": [1,\n 2]}'")).toMatchObject({ data: Buffer.from('{"a": [1,\n 2]}') });
    expect(read("set /a '\u00fc\u0436\u{1f600}'")).toMatchObject({ data: Buffer.from("\u00fc\u0436\u{1f600}") });
    expect(read("set /a ''")).toMatchObject({ data: Buffer.alloc(0) });
  });

  test.each([
    ["set -v -1 /a x", "-v takes a version from 0 to 2147483647. Without it any version is meant."],
    ["set -v 2147483648 /a x", "-v takes a version from 0 to 2147483647. Without it any version is meant."],
    ["delete -v x /a", "-v takes a version from 0 to 2147483647. Without it any version is meant."],
    ["set -v 1 -v 2 /a x", "set takes -v once."],
    ["set -b /a x", "With -b the data is base64, with its = at the end."],
    ["set -b /a eA", "With -b the data is base64, with its = at the end."],
    ["set -b /a 'eA== '", "With -b the data is base64, with its = at the end."],
    ["set /a", "Write set [-s] [-v <version>] [-b] <path> <data>. Flags stand before the path."],
    ["set /a x -v 3", "Write set [-s] [-v <version>] [-b] <path> <data>. Flags stand before the path."],
    ["set -x /a x", "Write set [-s] [-v <version>] [-b] <path> <data>."],
    ["delete /a /b", "Write delete [-v <version>] <path>. Flags stand before the path."],
    ["setAcl /a", "Write setAcl [-s] [-v <version>] <path> <acl>. Flags stand before the path."],
    ["setAcl /a world:anyone", "An access list is scheme:id:permissions, joined by commas, for example auth::cdrwa."],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(`${sentence} Nothing was sent.`);
  });
});

describe("a flag behind the path", () => {
  const EPHEMERAL =
    "An ephemeral node ends with the session that made it, so it would vanish when Studio closes the connection. Nothing was sent.";
  const BEHIND =
    "A word behind the path is written as a flag, and flags stand before the path. A value meant as data stands between single quotes. Nothing was sent.";

  test("is refused by each command that takes data, and never read as data", () => {
    for (const name of ["create", "set", "setAcl"] as const) {
      for (const flag of Object.keys(ZOOKEEPER_COMMANDS[name].flags)) {
        expect(refusal(`${name} /a ${flag}`)).toBe(BEHIND);
      }
      for (const [flag, reason] of Object.entries(ZOOKEEPER_COMMANDS[name].leftOut)) {
        expect(refusal(`${name} /a ${flag}`)).toBe(`${reason} Nothing was sent.`);
      }
    }
    for (const text of ["create /a -t 1000", "create /a x -s"]) expect(refusal(text)).toBe(BEHIND);
  });

  test("is refused joined to another one, to its value and where no command has it, unless it is quoted", () => {
    for (const text of ["create /a -es", "create /a -se", "create /a x -es"]) expect(refusal(text)).toBe(EPHEMERAL);
    for (const word of ["-t5000", "-version", "-epsilon", "-x", "-S", "--data", "--"]) {
      for (const name of ["create", "set", "setAcl"]) expect(refusal(`${name} /a ${word}`)).toBe(BEHIND);
      expect(read(`set /a '${word}'`)).toMatchObject({ data: Buffer.from(word) });
    }
  });

  test("that is left out has its reason, before the path and behind it", () => {
    for (const text of [
      "create -e /a",
      "create /a -e",
      "create /a x -e",
      "create /a x auth::cdrwa -e",
      "create -s /a -e",
    ])
      expect(refusal(text)).toBe(EPHEMERAL);
    for (const [name, { leftOut }] of Object.entries(ZOOKEEPER_COMMANDS)) {
      for (const [flag, reason] of Object.entries(leftOut)) {
        expect(refusal(`${name} ${flag} /a`)).toBe(`${reason} Nothing was sent.`);
        expect(refusal(`${name} /a ${flag}`)).toBe(`${reason} Nothing was sent.`);
      }
    }
  });
});

describe("a text is refused", () => {
  const watches = "Watches are not offered: a run ends, and nobody would hear the event.";
  const holds = "The connection holds the server and the sign-in.";
  const deletes = "Studio deletes one node at a time, and only one without children.";
  test.each([
    ["", `Write one command. ${TAKES}`],
    ["# only a comment", `Write one command. ${TAKES}`],
    ["SELECT 1", `This is no command of this editor. ${TAKES}`],
    ["LS /", `This is no command of this editor. ${TAKES}`],
    ["toString /", `This is no command of this editor. ${TAKES}`],
    [
      "zkCli.sh -server localhost:2181 ls /",
      "Write the command alone, without zkCli.sh and -server: the connection names the server. Nothing was sent.",
    ],
    [
      "./bin/zkCli.sh ls /",
      "Write the command alone, without zkCli.sh and -server: the connection names the server. Nothing was sent.",
    ],
    ["ls -R /", "Studio lists one level at a time. Use the Keys panel, or ls for the node below. Nothing was sent."],
    ["ls -w /", `${watches} Nothing was sent.`],
    ["get -s -w /a", `${watches} Nothing was sent.`],
    ["stat -w /a", `${watches} Nothing was sent.`],
    ...["addWatch", "removewatches", "printwatches"].map((name) => [`${name} /a`, `${watches} Nothing was sent.`]),
    ...["deleteall", "rmr"].map((name) => [`${name} /a`, `${deletes} Nothing was sent.`]),
    ...["addauth", "connect", "close", "quit", "exit"].map((name) => [`${name} x`, `${holds} Nothing was sent.`]),
    ...["reconfig", "setquota", "delquota", "listquota", "sync", "history", "redo", "version"].map((name) => [
      `${name} /a`,
      `${name} is not offered. Nothing was sent.`,
    ]),
    ["config", "Read the ensemble with get /zookeeper/config. Nothing was sent."],
    [
      "getEphemerals /",
      "It lists the ephemeral nodes of the asking session, and Studio's makes none. The column ephemeralOwner of ls shows them. Nothing was sent.",
    ],
    ["ls", "Write ls [-s] [--data] <path>. Flags stand before the path. Nothing was sent."],
    ["whoami /", "Write whoami. Flags stand before the path. Nothing was sent."],
    ["get a", "A path begins with /. Nothing was sent."],
    ["get '-s'", "A path begins with /. Nothing was sent."],
    ["get /a/", "A path has no / at its end. Nothing was sent."],
  ] as [string, string][])("%j", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });

  test("where a shell would read more than one command, or another word", () => {
    for (const text of [
      "ls /; ls /a",
      "ls / | get /a",
      "ls /\nls /a",
      "get $HOME",
      "get /a`b`",
      "get '/a",
      "ls / > x",
    ]) {
      expect(refusal(text)).toEndWith("Nothing was sent.");
      expect(refusal(text)).not.toStartWith("read");
    }
  });

  test("where a quote opens inside of a word, which zkCli.sh keeps and a shell takes away", () => {
    for (const text of [
      'set /a {"a":1}',
      'create /a {"a":1} auth::cdrwa',
      "set /a it's' x",
      'delete /names/"quoted"',
      'set \\\n /a \\\n x"y\n z"',
      'set /a \\"x"y"',
      `set /a '{"a":"it's","b":"it's"}'`,
      `set /a '{"a":"it's","b":"that's"}' -1`,
      `set /a "x"'y'`,
      "set /a 'it''s'",
      "set /a x\\'\\''y z'",
    ]) {
      expect(refusal(text)).toBe(
        `A word with a quote in it stands between single quotes as a whole, for example '{"a":1}'. Nothing was sent.`,
      );
    }
    for (const [text, data] of [
      [`set /a '{"a":1}'`, '{"a":1}'],
      [`set /a 'it'\\''s'`, "it's"],
      [`set /a "it's"`, "it's"],
      [`set /a \\{\\"a\\":1\\}`, '{"a":1}'],
      [`set /a 'one\n "two"'`, 'one\n "two"'],
      ["set /a C:\\temp", "C:temp"],
      ["set /a 'C:\\temp'", "C:\\temp"],
      ["set /a a\\ b\\$c\\\\d", "a b$c\\d"],
      ["set /a one\\\ntwo", "onetwo"],
    ] as const) {
      expect(read(text)).toMatchObject({ data: Buffer.from(data) });
    }
  });

  test("a single quote within single quotes is taken as the package writes one", () => {
    for (const data of ["it's", "'", "''", "\\'", '{"a":"it\'s","b":"that\'s"}']) {
      expect(read(`set /a ${quoteShellWord(data)}`)).toMatchObject({ data: Buffer.from(data) });
    }
  });

  test("above 1 MiB, and is read below", () => {
    const text = (length: number) => `set /a '${"x".repeat(length - 9)}'`;
    expect(read(text(1_048_576)).name).toBe("set");
    expect(refusal(text(1_048_577))).toBe("The command is larger than 1 MiB. Nothing was sent.");
  });

  test("with more than 10,000 words or shell characters, which data between quotes does not count for", () => {
    const crowded =
      "The command has too many words or shell characters. Put the data between single quotes. Nothing was sent.";
    for (const mark of ["a ", ";", "$", "`", ">", "a\n", "a\t"]) {
      expect(refusal(`set /a ${mark.repeat(10_001)}`)).toBe(crowded);
      expect(refusal(`set /a ${mark.repeat(9_000)}`)).not.toBe(crowded);
    }
    expect(refusal(`set /a "${"$".repeat(10_001)}"`)).toBe(crowded);
    expect(read(`ls  /${" \n".repeat(20_000)}`)).toMatchObject({ name: "ls" });
    const data = '{ "a": "$x; `y`" }\n'.repeat(20_000);
    for (const text of [`# it's a comment\nset /a '${data}'`, `set /a#b '${data}'`, `set "/a" '${data}' # it's done`]) {
      expect(read(text)).toMatchObject({ name: "set", data: Buffer.from(data) });
    }
    expect(read(`set /a \\'${"b".repeat(20_000)}\\ c`)).toMatchObject({ name: "set" });
    expect(read(`set /a "${'\\"  '.repeat(20_000)}"`)).toMatchObject({ data: Buffer.from('"  '.repeat(20_000)) });
  });

  test("without a word of it, so that no value stands in a sentence", () => {
    for (const text of [
      "hunter22 /a",
      "set -hunter22 /a x",
      "set -b /a hunter22!",
      "create /a x hunter22",
      "set -v hunter22 /a x",
      "set /a -hunter22",
      "create /a x -hunter22",
      "create /a x --hunter22",
    ]) {
      expect(refusal(text)).not.toContain("hunter22");
    }
  });
});

test.each(["a", " ", "'", '"', "\\", "-s ", "#", "\n", "/", ":"])(
  "a megabyte of %j is read in well under two seconds",
  (part) => {
    for (const lead of ["", "ls ", "set /a ", "create /a x "]) {
      const started = performance.now();
      readCommand(lead + part.repeat(1_000_000 / part.length));
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  },
  10_000,
);
