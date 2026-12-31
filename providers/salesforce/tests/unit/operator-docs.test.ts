/**
 * What an operator reads before Studio is given a secret: that nobody has run the package against Salesforce, what a
 * click costs, which address the secret goes to, and that the rights of one user are everybody's.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { DESCRIBED } from "../../src/describes";
import { readMyDomain } from "../../src/my-domain";
import { soqlTable } from "../../src/functions";
import { FUNCTIONS } from "../../src/soql-words";

const read = (file: string) => readFileSync(path.join(import.meta.dir, "..", "..", file), "utf8");
const document = read("docs/salesforce.md");
const readme = read("README.md");

test("both documents open by saying that the package has not been run against Salesforce", () => {
  // A service that was measured is a row with the day it was, and no version.
  const measured = manifest.compatibility.some(({ versions }) => (versions.kind as string) === "service");
  for (const text of [document, readme]) {
    const [, , first] = text.split("\n");
    expect(first === "This package has not been run against Salesforce yet.").toBe(!measured);
  }
});

test("each field of the dialog is described", () => {
  const described = [...(document.split(/^## /m)[1] ?? "").matchAll(/^\| `(\w+)` \|/gm)].map((match) => match[1]);
  expect(described).toEqual(manifest.engines[0]!.connection.fields);
});

test("the hosts it says are taken are, and the ones it says are not are not", () => {
  const [, taken = "", refused = ""] = /### Hosts\n([\s\S]*?)\nNot taken are([^\n]*)/.exec(document) ?? [];
  const hosts = (text: string) =>
    [...text.matchAll(/`([\w<>.-]+\.com)`/g)].map(([, host]) => host!.replace("<name>", "example"));
  expect(hosts(taken)).toHaveLength(3);
  for (const host of hosts(taken)) expect(readMyDomain(host)).toEndWith(".my.salesforce.com");
  expect(hosts(refused)).toEqual(["login.salesforce.com", "test.salesforce.com"]);
  for (const host of hosts(refused)) expect(() => readMyDomain(host)).toThrow("Nothing was sent.");
});

test("the numbers it gives are the source's", () => {
  const { standard, custom, setting } = DESCRIBED;
  expect(document).toContain(`at most ${standard} standard objects, ${custom} custom ones and ${setting} settings`);
  expect(document).toContain(`SOQL's ${FUNCTIONS.length}`);
  expect(document).toContain(`\`${soqlTable(["Account"])}\``);
});

test("it says whose rights hold, and that what composites cost is documented and not measured", () => {
  expect(document).toContain("Everybody who uses the connection in Studio sees what the Run As user may see");
  expect(document).toContain("documented as one call");
  expect(readme).toContain("documented as one call");
});
