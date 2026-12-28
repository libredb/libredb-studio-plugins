/** Test Connection's cautions: the two reasons a key that works shows an empty tree. */
import { expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { refused, scripted } from "../helpers/scripted";

const cautions = (reply: object | Error) => checkCautions(scripted({ ListTables: reply as never }).send, "eu-west-1");

test("a key that lists a table has none", async () => {
  expect(await cautions({ TableNames: ["a"] })).toEqual([]);
});

test("a key that may not list, and one that lists nothing, are told apart", async () => {
  expect(await cautions(refused("AccessDeniedException", "ListTables"))).toEqual([
    {
      id: "tables-not-listed",
      text: "This key may not list tables, so the tree stays empty. Allow dynamodb:ListTables, or name the table in the editor.",
    },
  ]);
  expect(await cautions({ TableNames: [] })).toEqual([
    {
      id: "no-tables",
      text: "This key lists no table in eu-west-1. On AWS, check that Host names the right region.",
    },
  ]);
});
