/** What the statement's own list says of the columns. The forms are those of the SOQL reference. */
import { expect, test } from "bun:test";
import { readStatement } from "../../src/gate";
import { selectListOf } from "../../src/select-list";

const listOf = (statement: string) => selectListOf(readStatement(statement).tokens);

test.each<[string, readonly string[]]>([
  ["SELECT Id, Name FROM Account", ["Id", "Name"]],
  ["SELECT Owner.Name, Owner.Manager.Email FROM Account", ["Owner.Name", "Owner.Manager.Email"]],
  ["SELECT a.Name, A.Owner.Name FROM Account a WHERE a.Name = 'x'", ["Name", "Owner.Name"]],
  ["SELECT a.Name FROM Account AS a", ["Name"]],
  ["SELECT Account.Name, account.Owner.Name FROM Account", ["Name", "Owner.Name"]],
  ["SELECT Account.Name, Contact.LastName FROM Contact", ["Account.Name", "LastName"]],
  ["SELECT c.LastName, a.Name FROM Contact c, c.Account a WHERE a.Name = 'x'", ["LastName", "Account.Name"]],
  ["SELECT Name n, MAX(Amount) max, COUNT(Id) FROM Opportunity GROUP BY Name", ["n", "max"]],
  ["SELECT FIELDS(ALL) FROM Account LIMIT 200", []],
  ["SELECT Id, FIELDS(CUSTOM) FROM Account LIMIT 200", ["Id"]],
  ["SELECT Id, TYPEOF What WHEN Account THEN Phone, Name ELSE Id END, Subject FROM Event", ["Id", "Subject"]],
  ["SELECT Name, (SELECT LastName, Account.Name FROM Contacts LIMIT 1), Id FROM Account", ["Name", "Contacts", "Id"]],
  ["SELECT Name, (SELECT LastName FROM Account.Contacts) FROM Account", ["Name", "Contacts"]],
  ["SELECT HOUR_IN_DAY(convertTimezone(CreatedDate)) hour, SUM(Amount) FROM Opportunity GROUP BY Id", ["hour"]],
  ["SELECT Id FROM Account WHERE Id IN (SELECT AccountId FROM Contact)", ["Id"]],
  ["select from.name from Account", ["from.name"]],
  ["SELECT Id FROM Account LIMIT 5", ["Id"]],
])("%s", (statement, paths) => {
  expect(listOf(statement)).toEqual({ paths, isCount: false });
});

test("COUNT() alone answers a number", () => {
  for (const statement of ["SELECT COUNT() FROM Account", "select count ( ) from Account WHERE Name = 'x'"]) {
    expect(listOf(statement)).toEqual({ paths: [], isCount: true });
  }
  expect(listOf("SELECT COUNT(Id) FROM Account").isCount).toBe(false);
  expect(listOf("SELECT COUNT(), Id FROM Account").isCount).toBe(false);
});

test("a statement that is no query to Salesforce is read without an error", () => {
  for (const statement of [
    "SELECT",
    "SELECT Id",
    "SELECT FROM",
    "SELECT , FROM A",
    "SELECT Id FROM",
    "SELECT (Id) FROM A,",
  ]) {
    expect(listOf(statement).isCount).toBe(false);
  }
});
