/** The locks of a read-only connection: what passes, and the role a super user's statement is run as. */
import { describe, expect, test } from "bun:test";
import { verdictOf } from "../../src/gate";
import { readRole, refuseWrite } from "../../src/read-only";
import { readText } from "../../src/texts";
import { refusedIn } from "../helpers/refused";

const verdict = (text: string) => verdictOf(readText(text));
const role = (text: string): string => JSON.stringify(readRole(verdict(text).tables));
const READS = '{"read":true,"insert":false,"update":false,"delete":false,"attribute_permissions":[]}';

test.each(["INSERT INTO t (id) VALUES (1)", "UPDATE dev.t SET a = 1", "DELETE FROM t"])(
  "no write passes: %s",
  (text) => {
    expect(refusedIn(() => refuseWrite({ readOnly: true, verdict: verdict(text) }))).toBe(
      `${text.split(" ")[0]} is a write, and this connection is read-only: turn off Read-only in its settings to run it. Nothing was sent.`,
    );
    refuseWrite({ readOnly: false, verdict: verdict(text) });
  },
);

test("a SELECT passes", () => {
  refuseWrite({ readOnly: true, verdict: verdict("SELECT * FROM shop.dog") });
});

describe("the role", () => {
  test("may read the tables of the statement and nothing else", () => {
    expect(role("SELECT 1")).toBe('{"super_user":false,"operations":["sql"]}');
    expect(role("SELECT * FROM shop.dog JOIN shop.cat ON dog.a = cat.b, `my db`.t")).toBe(
      `{"super_user":false,"operations":["sql"],"shop":{"tables":{"dog":${READS},"cat":${READS}}},"my db":{"tables":{"t":${READS}}}}`,
    );
  });

  test("names a table like a member every object has", () => {
    expect(role("SELECT * FROM __proto__.constructor, constructor.__proto__")).toBe(
      `{"super_user":false,"operations":["sql"],"__proto__":{"tables":{"constructor":${READS}}},"constructor":{"tables":{"__proto__":${READS}}}}`,
    );
  });

  test.each([
    ["SELECT * FROM dog", "write the table as database.table"],
    ["SELECT * FROM shop.dog, cat", "write the table as database.table"],
    ["SELECT * FROM system.hdb_info", "users and roles"],
    ["SELECT * FROM shop.dog JOIN `System`.hdb_role ON dog.a = hdb_role.b", "users and roles"],
    ...["super_user", "cluster_user", "structure_user", "operations", "SUPER_USER"].map((name) => [
      `SELECT * FROM ${name}.t`,
      "take the name for a right",
    ]),
  ])("is not made for %s", (text, reason) => {
    expect(refusedIn(() => role(text as string))).toContain(reason as string);
  });
});
