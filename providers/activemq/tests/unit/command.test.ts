/** The editor's text as one command, and the words of each refusal. */
import { describe, expect, test } from "bun:test";
import { readCommand } from "../../src/command";
import { PRODUCTS } from "../../src/product";

const artemis = (text: string) => readCommand(text, PRODUCTS.artemis);
const classic = (text: string) => readCommand(text, PRODUCTS.activemq);
const browse = (queue: string, limit = 50, filter?: string) => ({ name: "browse", queue, limit, filter }) as const;

describe("a browse", () => {
  test.each<[string, ReturnType<typeof browse>]>([
    ["browse orders", browse("orders")],
    ["browse orders limit 20", browse("orders", 20)],
    ["browse orders where region = 'eu'", browse("orders", 50, "region = 'eu'")],
    ["browse orders limit 20 where region = 'eu'", browse("orders", 20, "region = 'eu'")],
    [
      "browse orders\n  limit 20\n  where region = 'eu'\n  AND n > 3\n",
      browse("orders", 20, "region = 'eu'\n  AND n > 3"),
    ],
    ["browse orders\r\nlimit 20\r\nwhere n = 1\r\n", browse("orders", 20, "n = 1")],
    ['browse "a b" limit 1', browse("a b", 1)],
    ['browse "q\\"x\\u0130"', browse('q"x\u0130')],
    ["browse limit", browse("limit")],
    ["browse where", browse("where")],
    ["browse limit limit 3", browse("limit", 3)],
    ["browse where where n = 1", browse("where", 50, "n = 1")],
    ["browse #x", browse("#x")],
    ["browse addr::queue", browse("addr::queue")],
    ["\uFEFF\n  # the newest\n#again\n\nbrowse orders", browse("orders")],
    ["browse orders where name = 'limit 5'", browse("orders", 50, "name = 'limit 5'")],
  ])("%j", (text, command) => {
    expect(artemis(text)).toEqual(command);
    expect(classic(text)).toEqual(command);
  });

  test("takes as many messages as the product shows", () => {
    expect(artemis("browse a limit 1000")).toMatchObject({ limit: 1_000 });
    expect(classic("browse a limit 400")).toMatchObject({ limit: 400 });
    for (const count of ["1001", "0", "-1", "1.5", "many", "", "99999999999", "0x10", "\u0661"]) {
      expect(artemis(`browse a limit ${count}`)).toEqual({ refusal: "limit takes a number from 1 to 1,000." });
    }
    expect(classic("browse a limit 401")).toEqual({
      refusal: "limit takes a number from 1 to 400, since ActiveMQ Classic shows a browser no more.",
    });
  });
});

test.each([
  ["queues", { name: "queues" }],
  ["  connections  ", { name: "connections" }],
  ["consumers", { name: "consumers", queue: undefined }],
  ["consumers orders", { name: "consumers", queue: "orders" }],
  ['consumers "a b"\n\n', { name: "consumers", queue: "a b" }],
])("%j is a command of both", (text, command) => {
  expect(artemis(text)).toEqual(command as never);
  expect(classic(text)).toEqual(command as never);
});

test("each product has commands of its own, and says what stands in the place of one it has not", () => {
  expect(artemis("addresses")).toEqual({ name: "addresses" });
  expect(classic("topics")).toEqual({ name: "topics" });
  expect(classic("subscriptions")).toEqual({ name: "subscriptions" });
  expect(classic("message orders ID:a-1:1:1:1:1")).toEqual({ name: "message", queue: "orders", id: "ID:a-1:1:1:1:1" });
  expect(artemis("topics")).toEqual({ refusal: "Apache Artemis has no topics. Use addresses." });
  for (const text of ["subscriptions", "message a b"]) expect(artemis(text)).toHaveProperty("refusal");
  expect(classic("addresses")).toHaveProperty("refusal");
});

const OPTIONS = "Behind browse <queue> come limit <number> and where <filter>, each once and in this order.";
const ONE = "One command at a time.";

test.each([
  ["", "There is no command to run."],
  [" \n\t\n# only a comment", "There is no command to run."],
  ["purge orders", "This connection only looks: purge is not offered."],
  ["DELETE orders", "This connection only looks: DELETE is not offered."],
  ["Browse orders", "Browse is no command here. It takes browse, queues, addresses, consumers and connections."],
  ['"browse" orders', "browse is no command here. It takes browse, queues, addresses, consumers and connections."],
  ["select", "select is no command here. It takes browse, queues, addresses, consumers and connections."],
  ["constructor", "constructor is no command here. It takes browse, queues, addresses, consumers and connections."],
  ["browse", "browse takes the name of a queue, as in browse orders limit 20."],
  ["browse 'a b'", "Write a name with a blank in double quotes."],
  [
    'browse "a b',
    'A name in double quotes is written as in JSON, such as "a name", with a blank or nothing behind it.',
  ],
  [
    'browse "a"b',
    'A name in double quotes is written as in JSON, such as "a name", with a blank or nothing behind it.',
  ],
  [
    'browse "\\x"',
    'A name in double quotes is written as in JSON, such as "a name", with a blank or nothing behind it.',
  ],
  ['browse ""', "A name takes 1 to 4,096 characters, no NUL and no half of a character."],
  ['browse "a\\u0000"', "A name takes 1 to 4,096 characters, no NUL and no half of a character."],
  ['browse "\\ud83d"', "A name takes 1 to 4,096 characters, no NUL and no half of a character."],
  [`browse ${"x".repeat(4_097)}`, "A name takes 1 to 4,096 characters, no NUL and no half of a character."],
  ["browse a b", OPTIONS],
  ["browse a limit 1 limit 2", OPTIONS],
  ['browse a "limit" 1', OPTIONS],
  ["browse a where", "where takes a filter, such as where region = 'eu'."],
  ["browse a where n = 1 limit 5", "limit stands before where."],
  ["browse a\nbrowse b", ONE],
  ["browse a limit 1\nqueues", ONE],
  ["browse\na", ONE],
  ["queues\nqueues", ONE],
  ["consumers a\nconsumers b", ONE],
  ["queues now", "queues takes nothing behind it."],
  ["consumers a b", "consumers takes the name of one queue, or nothing for all."],
  [`# ${"x".repeat(16_384)}\nqueues`, "A command takes at most 16,384 bytes."],
])("%j is refused", (text, refusal) => {
  expect(artemis(text)).toEqual({ refusal });
});

test("an unknown word is shown in part and without what would hide the rest", () => {
  const { refusal } = artemis(`${"a".repeat(39)}\u202e${"b".repeat(500)}`) as { refusal: string };
  expect(refusal).not.toContain("\u202e");
  expect(refusal.length).toBeLessThan(200);
});

test.each([
  ["message", "message takes the name of a queue and the id of a message, as the column id shows it."],
  ["message a", "message takes the name of a queue and the id of a message, as the column id shows it."],
  ["message a b c", "message takes the name of a queue and the id of a message, as the column id shows it."],
  ["message a\nb", ONE],
  ['message a ""', "An id takes 1 to 1,024 characters and no control character."],
  ['message a "x\\n"', "An id takes 1 to 1,024 characters and no control character."],
  [`message a ${"x".repeat(1_025)}`, "An id takes 1 to 1,024 characters and no control character."],
])("%j is refused on ActiveMQ Classic", (text, refusal) => {
  expect(classic(text)).toEqual({ refusal });
});
