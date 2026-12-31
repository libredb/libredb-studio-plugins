/** The editor's commands: every flag and form of them, and the reason of each refusal. */
import { describe, expect, test } from "bun:test";
import { quoteShellWord } from "@libredb/provider-sdk/console";
import { CONSUL_COMMANDS, type EditorCommand, readCommand } from "../../src/command";

const TAKES =
  "It takes kv get, kv put, kv delete, catalog datacenters, catalog nodes, catalog services, health service, health checks, health node and health state.";
const GET_FORM =
  "Write kv get [-base64] [-stale] <key>, kv get -recurse [-base64] [-stale] [<prefix>] or kv get -keys [-separator=<text>] [-stale] [<prefix>].";
const PUT_FORM = "Write kv put [-cas -modify-index=<n>] [-flags=<n>] [-base64] <key> <data>.";
const PUT_WORDS =
  "kv put takes one key and its data, and data with a space in it stands between single quotes. Flags stand before it.";
const QUOTED = `A word with a quote in it stands between single quotes as a whole, for example '{"a":1}'.`;

function read(text: string): EditorCommand {
  const command = readCommand(text);
  if ("refusal" in command) throw new Error(command.refusal);
  return command;
}

/** The refusal without its end, which every one has. */
function refusal(text: string): string {
  const command = readCommand(text);
  if (!("refusal" in command)) return `read ${JSON.stringify(command)}`;
  expect(command.refusal).toEndWith(" Nothing was sent.");
  return command.refusal.slice(0, -" Nothing was sent.".length);
}

test("the table is ten commands, and says which of them write", () => {
  expect(Object.entries(CONSUL_COMMANDS).map(([name, { writes }]) => [name, writes])).toEqual([
    ["kv get", false],
    ["kv put", true],
    ["kv delete", true],
    ["catalog datacenters", false],
    ["catalog nodes", false],
    ["catalog services", false],
    ["health service", false],
    ["health checks", false],
    ["health node", false],
    ["health state", false],
  ]);
  expect(Object.isFrozen(CONSUL_COMMANDS)).toBe(true);
});

describe("kv get", () => {
  const key = { name: "kv get", form: "key", key: "app/a", base64: false, stale: false, writes: false } as const;
  const recurse = {
    name: "kv get",
    form: "recurse",
    prefix: "app/",
    base64: false,
    stale: false,
    writes: false,
  } as const;
  const keys = { name: "kv get", form: "keys", prefix: "app/", separator: "/", stale: false, writes: false } as const;

  test("reads one key as it is written", () => {
    expect(read("kv get app/a")).toEqual(key);
    expect(read("consul kv get app/a")).toEqual(key);
    expect(read("kv get -base64 --stale -detailed app/a")).toEqual({ ...key, base64: true, stale: true });
    for (const odd of ["a//b", "../a", "/a", " a "]) expect(read(`kv get '${odd}'`)).toEqual({ ...key, key: odd });
    expect(read("kv get -- -a")).toEqual({ ...key, key: "-a" });
    expect(read("kv get '-a'")).toEqual({ ...key, key: "-a" });
  });

  test("reads or names the keys under a prefix, and all of them without one", () => {
    expect(read("kv get -recurse app/")).toEqual(recurse);
    expect(read("kv get -base64 -recurse")).toEqual({ ...recurse, prefix: "", base64: true });
    expect(read("kv get -keys app/")).toEqual(keys);
    expect(read("kv get -keys ''")).toEqual({ ...keys, prefix: "" });
    expect(read("kv get -keys -separator=: app/")).toEqual({ ...keys, separator: ":" });
    expect(read("kv get -keys -separator : -stale app/")).toEqual({ ...keys, separator: ":", stale: true });
    const { separator: _separator, ...whole } = keys;
    expect(read("kv get -keys -separator= app/")).toEqual(whole);
    expect(read("kv get -keys -separator '' app/")).toEqual(whole);
  });

  test.each([
    ["kv get", "kv get takes one key. Flags stand before it."],
    ["kv get a b", "kv get takes one key. Flags stand before it."],
    ["kv get a -stale", "kv get takes one key. Flags stand before it."],
    ["kv get ''", "A key has 1 to 4,096 bytes of text in Studio."],
    ["kv get -recurse a b", "kv get -recurse takes one prefix at most. Flags stand before it."],
    ["kv get -recurse -keys a", "-recurse does not go with -keys."],
    ["kv get -keys -base64 a", "-base64 does not go with -keys, which reads no value."],
    ["kv get -separator=/ a", "-separator goes with -keys alone."],
    ["kv get -recurse -separator=/ a", "-separator goes with -keys alone."],
    ["kv get -keys -separator", "-separator needs a value."],
    ["kv get -base64=true a", "-base64 takes no value."],
    ["kv get -stale -stale a", "kv get takes -stale once."],
    ["kv get -cas a", GET_FORM],
    ["kv get -x a", GET_FORM],
    ["kv get ---stale a", "kv get takes one key. Flags stand before it."],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });

  test("lists under no name an address would shorten", () => {
    for (const form of ["-recurse", "-keys"]) {
      for (const prefix of ["/a", "a//", "a/../b", "' a'"]) {
        expect(refusal(`kv get ${form} ${prefix}`)).toStartWith("Studio does not list a name that begins with /");
      }
    }
  });
});

describe("kv put", () => {
  const put = { name: "kv put", key: "a", value: Buffer.from("x"), writes: true } as const;

  test("takes a key, its data and its flags", () => {
    expect(read("kv put a x")).toEqual(put);
    expect(read("kv put -flags=42 a x")).toEqual({ ...put, flags: "42" });
    expect(read("kv put -flags 18446744073709551615 a x")).toEqual({ ...put, flags: "18446744073709551615" });
    expect(read("kv put -cas -modify-index=7 a x")).toEqual({ ...put, index: "7" });
    expect(read("kv put -modify-index=0 -cas a x")).toEqual({ ...put, index: "0" });
    expect(read("kv put -base64 a AAEC/w==")).toEqual({ ...put, value: Buffer.from([0, 1, 2, 255]) });
    expect(read("kv put dir/ ''")).toEqual({ ...put, key: "dir/", value: Buffer.alloc(0) });
  });

  test("takes data with quotes, lines and a hyphen at its start", () => {
    for (const data of ['{"a": [1,\n 2]}', "-5", "-- x", "\u00fc\u{1f600}", "a#b", "$HOME `x`", "-cas"]) {
      expect(read(`kv put a '${data}'`)).toEqual({ ...put, value: Buffer.from(data) });
    }
    expect(read(`kv put a '{"it":'\\''s'\\''}'`)).toEqual({ ...put, value: Buffer.from(`{"it":'s'}`) });
    expect(read(`kv put a "it's"`)).toEqual({ ...put, value: Buffer.from("it's") });
    expect(read("kv put a -5")).toEqual({ ...put, value: Buffer.from("-5") });
    expect(read("kv put -- a -cas")).toEqual({ ...put, value: Buffer.from("-cas") });
  });

  test.each([
    ["kv put", PUT_WORDS],
    ["kv put a", "kv put needs the data. Write '' for an empty value."],
    ["kv put a b c", PUT_WORDS],
    ["kv put -x a b", PUT_FORM],
    ["kv put -stale a b", PUT_FORM],
    ["kv put -cas a b", "-cas and -modify-index stand together."],
    ["kv put -modify-index=3 a b", "-cas and -modify-index stand together."],
    ["kv put -cas -modify-index=-1 a b", "-modify-index takes a number from 0 to 18446744073709551615."],
    ["kv put -flags=18446744073709551616 a b", "-flags takes a number from 0 to 18446744073709551615."],
    ["kv put -flags=0x1 a b", "-flags takes a number from 0 to 18446744073709551615."],
    ["kv put -flags=010 a b", "-flags takes a number without a 0 in front, which the consul command reads otherwise."],
    [
      "kv put -cas -modify-index=00 a b",
      "-modify-index takes a number without a 0 in front, which the consul command reads otherwise.",
    ],
    ["kv put -flags= a b", "-flags takes a number from 0 to 18446744073709551615."],
    ["kv put a -", "The data - stands for standard input, which the editor has not. Write the data itself."],
    ["kv put a -cas", "Flags stand before the key. To store this text, put it between single quotes."],
    ["kv put a -flags=3", "Flags stand before the key. To store this text, put it between single quotes."],
    ["kv put a --token=x", "Flags stand before the key. To store this text, put it between single quotes."],
    ["kv put -base64 a eA", "With -base64 the data is base64, with its = at the end."],
    ["kv put -base64 a 'eA== '", "With -base64 the data is base64, with its = at the end."],
    ["kv put '' b", "A key has 1 to 4,096 bytes of text in Studio."],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });

  test("reads no file, and writes no name an address would shorten", () => {
    for (const data of ["@file", "'@file'"]) {
      expect(refusal(`kv put a ${data}`)).toBe(
        "Data that begins with @ names a file for the consul command, and Studio reads none. To write such a text, give it with -base64.",
      );
    }
    for (const key of ["/a", "a//b", "a/../b", "'a '"]) {
      expect(refusal(`kv put ${key} x`)).toStartWith("Studio does not write a name that begins with /");
    }
  });
});

describe("kv delete", () => {
  test("takes one key, or every key under a prefix", () => {
    const key = { name: "kv delete", form: "key", key: "a//b", writes: true } as const;
    expect(read("kv delete a//b")).toEqual(key);
    expect(read("kv delete -cas -modify-index 12 a//b")).toEqual({ ...key, index: "12" });
    expect(read("kv delete -recurse app")).toEqual({ name: "kv delete", form: "recurse", prefix: "app", writes: true });
  });

  test.each([
    ["kv delete", "kv delete takes one key. Flags stand before it."],
    ["kv delete a -recurse", "kv delete takes one key. Flags stand before it."],
    ["kv delete -recurse", "Name the prefix whose keys are deleted."],
    ["kv delete -recurse ''", "Name the prefix whose keys are deleted."],
    [
      "consul kv delete -recurse /app/",
      "The consul command leaves out a / in front of the prefix, and here it would be a part of it. Leave it out.",
    ],
    ["kv delete -recurse a b", "kv delete -recurse takes one prefix. Flags stand before it."],
    ["kv delete -recurse -cas -modify-index=1 a", "-cas does not go with -recurse."],
    ["kv delete -cas a", "-cas and -modify-index stand together."],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });
});

describe("catalog and health", () => {
  test("take the forms of the table", () => {
    const stale = { stale: false, writes: false };
    expect(read("catalog datacenters") as unknown).toEqual({ name: "catalog datacenters", writes: false });
    expect(read("catalog nodes -stale -detailed") as unknown).toEqual({
      name: "catalog nodes",
      stale: true,
      writes: false,
    });
    expect(read("catalog services -tags") as unknown).toEqual({ name: "catalog services", ...stale });
    expect(read("health service 'a b'") as unknown).toEqual({ name: "health service", service: "a b", ...stale });
    expect(read("health checks web") as unknown).toEqual({ name: "health checks", service: "web", ...stale });
    expect(read("health node -stale -- -n") as unknown).toEqual({
      name: "health node",
      node: "-n",
      stale: true,
      writes: false,
    });
    for (const state of ["any", "passing", "warning", "critical"]) {
      expect(read(`health state ${state}`) as unknown).toEqual({ name: "health state", state, ...stale });
    }
  });

  test.each([
    ["catalog datacenters -stale", "Write catalog datacenters."],
    ["catalog nodes web", "catalog nodes takes no word behind its flags. Flags stand before it."],
    ["health service", "health service takes one name. Flags stand before it."],
    ["health service ..", "This name cannot be asked for."],
    ["health node a b", "health node takes one name. Flags stand before it."],
    ["health state maintenance", "health state takes any, passing, warning or critical."],
    ["health state Critical", "health state takes any, passing, warning or critical."],
    ["health state", "health state takes one state. Flags stand before it."],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });
});

describe("what the consul command has and this editor has not", () => {
  test("is refused with its reason, by the name of each command", () => {
    for (const word of ["lock", "watch", "event", "exec", "monitor"]) {
      expect(refusal(`consul ${word} x`)).toBe(
        `${word} runs until it is stopped, or runs a command, and is not offered.`,
      );
    }
    for (const word of (
      "members info operator acl intention config connect peering services snapshot keyring maint join leave " +
      "force-leave reload login logout debug rtt tls troubleshoot validate version agent resource"
    ).split(" ")) {
      expect(refusal(word)).toBe(`${word} is not offered.`);
      expect(refusal(`consul ${word} list -x`)).toBe(`${word} is not offered.`);
    }
    for (const words of ["kv export", "kv import"]) {
      expect(refusal(`${words} app/`)).toBe(`${words} is not offered. Use kv get -recurse, or kv put for one key.`);
    }
  });

  test.each([
    ["kv put -acquire -session=x a b", "Locks need a session, and Studio opens none."],
    ["kv put -release a b", "Locks need a session, and Studio opens none."],
    [
      "kv get -http-addr=127.0.0.1:8500 a",
      "The connection holds the address, the token and the datacenter. Leave out -http-addr.",
    ],
    ["kv get -token x a", "The connection holds the address, the token and the datacenter. Leave out -token."],
    [
      "catalog nodes -datacenter=dc2",
      "The connection holds the address, the token and the datacenter. Leave out -datacenter.",
    ],
    ["kv get -namespace=x a", "Namespaces and partitions are not offered."],
    [
      "catalog nodes -service=web",
      "-service is not offered. Filter the rows in the grid, or name the service or the node with health.",
    ],
    [
      "catalog services -node-meta a=b",
      "-node-meta is not offered. Filter the rows in the grid, or name the service or the node with health.",
    ],
  ])("%s is refused", (text, sentence) => {
    expect(refusal(text)).toBe(sentence);
  });

  test.each([
    "GET /v1/kv/a",
    "PUT /v1/txn",
    "curl localhost:8500",
    "kv",
    "kv list",
    "KV get a",
    "constructor",
    "kv __proto__",
  ])("%s is no command of this editor", (text) => {
    expect(refusal(text)).toBe(`This is no command of this editor. ${TAKES}`);
  });

  test("an empty text asks for a command", () => {
    for (const text of ["", " \n", "# only a comment", "consul"]) {
      expect(refusal(text)).toBe(`Write one command. ${TAKES}`);
    }
  });
});

describe("the text", () => {
  test("is one line of a shell, and what a shell would act on is refused", () => {
    expect(read("# the root\n\n  kv get \\\n  a # end\n")).toMatchObject({ key: "a" });
    for (const text of [
      "kv get a; kv get b",
      "kv get a | x",
      "kv get $A",
      "kv get a > f",
      "kv get `x`",
      "kv get 'a",
      "kv put a \ud800",
    ]) {
      expect(readCommand(text)).toHaveProperty("refusal");
    }
    expect(readCommand("kv get a\nkv get b")).toHaveProperty("refusal");
  });

  test("a quote inside of a word is refused, in each word behind the command", () => {
    for (const text of [
      'kv put app/config {"debug":true}',
      'kv put app/config FOO="a b"',
      "kv put a it's' x",
      'kv get a"b"',
      'kv get -recurse a"b"',
      "kv get -keys -separator=''",
      'health service w"e"b',
      "kv put a \\'x'y'",
      `kv put a '{"a":"it's","b":"that's"}'`,
      `kv put a "x"'y'`,
      "kv put a x\\'\\''y z'",
    ]) {
      expect(refusal(text)).toBe(QUOTED);
    }
  });

  test("a single quote within single quotes is written as a shell writes it", () => {
    for (const data of ["it's", "'", "''", "\\'", '{"a":"it\'s","b":"that\'s"}']) {
      const { value } = read(`kv put a ${quoteShellWord(data)}`) as unknown as { readonly value: Buffer };
      expect(value.toString()).toBe(data);
    }
  });

  test("is read up to 1 MiB, and not where it would cost too much", () => {
    const data = "a".repeat(1_048_576 - "kv put a ''".length);
    expect(read(`kv put a '${data}'`)).toMatchObject({ key: "a" });
    expect(refusal(`kv put a '${data}b'`)).toBe("The command is larger than 1 MiB.");
    for (const crowd of [" a", ";", "$", " \\\n b"]) {
      const started = performance.now();
      expect(refusal(`kv get ${crowd.repeat(200_000)}`)).toStartWith("The command has too many words");
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });
});
