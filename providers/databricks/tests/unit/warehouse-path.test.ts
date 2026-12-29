/** What names a warehouse: its id, or the HTTP path its page shows. */
import { expect, test } from "bun:test";
import { DatabricksError } from "../../src/errors";
import { readWarehouse } from "../../src/warehouse-path";

const ID = "0123456789abcdef";

function refusal(typed: string): string {
  try {
    readWarehouse(typed);
  } catch (error) {
    if (!(error instanceof DatabricksError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error(`${typed} was taken`);
}

test.each([
  ID,
  ID.toUpperCase(),
  ` ${ID} `,
  `/sql/1.0/warehouses/${ID}`,
  `sql/1.0/warehouses/${ID}`,
  `/sql/1.0/endpoints/${ID}`,
])("%j names the warehouse", (typed) => {
  expect(readWarehouse(typed)).toEqual({ id: ID });
});

test("a workspace's number behind the path is kept", () => {
  expect(readWarehouse(`/sql/1.0/warehouses/${ID}?o=42`)).toEqual({ id: ID, workspaceId: "42" });
});

test.each(["/sql/protocolv1/o/42/0101-000000-abcdefgh", "sql/protocolv1/o/42/0101-000000-abcdefgh"])(
  "the path of a cluster is told: %s",
  (typed) => {
    expect(refusal(typed)).toBe(
      "This is the HTTP path of a cluster. The package runs statements on a SQL warehouse. Nothing was sent.",
    );
  },
);

test.each([
  "my warehouse",
  "0123456789abcde",
  `${ID}0`,
  "0123456789abcdeg",
  `/sql/1.0/warehouses/${ID}/`,
  `/sql/1.0/warehouses/../${ID}`,
  `/sql/2.0/warehouses/${ID}`,
  `/sql/1.0/warehouses/${ID}?o=x`,
  `${ID}?o=42&x=1`,
  `${ID}\n`.padEnd(20, "x"),
])("%j is refused", (typed) => {
  expect(refusal(typed)).toBe(
    "Warehouse must be the ID of a SQL warehouse, 16 digits and letters from a to f, or its HTTP path such as /sql/1.0/warehouses/<id>. Nothing was sent.",
  );
});

test("nothing typed is asked for", () => {
  expect(refusal("")).toBe(
    "Enter Warehouse ID or HTTP path: it stands under Connection details of the SQL warehouse. Nothing was sent.",
  );
});
