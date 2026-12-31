/**
 * The hosts a consumer secret may go to: the My Domain of an org, in each of the spellings a browser shows it in, and
 * nothing that only looks like one. The suffixes are those of Salesforce's page on My Domain URL formats, the
 * partitions the values of `domainPartition` in the Metadata API.
 */
import { describe, expect, test } from "bun:test";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { MY_DOMAIN, readMyDomain } from "../../src/my-domain";

const SUFFIXES = ["my.salesforce.com", "lightning.force.com", "my.salesforce-setup.com"];
const PARTITIONS = ["sandbox", "develop", "demo", "free", "patch", "scratch", "trailblaze"];

describe("an address of an org", () => {
  test("is read to its sign-in address from each suffix and each partition", () => {
    for (const suffix of SUFFIXES) {
      expect(readMyDomain(`mycompany.${suffix}`)).toBe("mycompany.my.salesforce.com");
      for (const partition of PARTITIONS) {
        expect(readMyDomain(`mycompany--dev.${partition}.${suffix}`)).toBe(
          `mycompany--dev.${partition}.my.salesforce.com`,
        );
      }
    }
  });

  test.each([
    ["  MyCompany.my.salesforce.com\n", "mycompany.my.salesforce.com"],
    ["https://mycompany.lightning.force.com/lightning/o/Account/list?filterName=Recent", "mycompany.my.salesforce.com"],
    ["https://mycompany.my.salesforce.com:443/", "mycompany.my.salesforce.com"],
    ["mycompany.my.salesforce.com.", "mycompany.my.salesforce.com"],
    ["a.my.salesforce.com#x", "a.my.salesforce.com"],
    [`${"a".repeat(63)}.my.salesforce.com`, `${"a".repeat(63)}.my.salesforce.com`],
    ["login-x.my.salesforce.com", "login-x.my.salesforce.com"],
  ])("%j", (typed, host) => {
    expect(readMyDomain(typed)).toBe(host);
  });
});

describe("nothing is sent to", () => {
  test.each([
    "",
    "mycompany",
    "my.salesforce.com",
    "salesforce.com",
    "mycompany.salesforce.com",
    "login.salesforce.com",
    "test.salesforce.com",
    "login.my.salesforce.com",
    "test.my.salesforce.com",
    "www.my.salesforce.com",
    "evil.my.salesforce.com.example.org",
    "evil.my.salesforce.com.example.org/x.my.salesforce.com",
    "example.org/x.my.salesforce.com",
    "example.org?x.my.salesforce.com",
    "example.org#x.my.salesforce.com",
    "a@b.my.salesforce.com",
    "https://a:b@c.my.salesforce.com",
    "x.my.salesforce.com@example.org",
    "x.my.salesforce.com:8443",
    "x.my.salesforce.com:443@example.org",
    "http://x.my.salesforce.com",
    "https:///x.my.salesforce.com",
    "x%2emy.salesforce.com",
    "x\\.my.salesforce.com",
    "x.unknown.my.salesforce.com",
    "a.b.sandbox.my.salesforce.com",
    "-x.my.salesforce.com",
    "x-.my.salesforce.com",
    `${"a".repeat(64)}.my.salesforce.com`,
    "x.my.salesforce.com..",
    "x.my.salesforcé.com",
    "x.my.ſalesforce.com",
    "ex\u0430mple.my.salesforce.com",
    "x.my.salesforce.com\nexample.org",
    "x .my.salesforce.com",
    "x.my-salesforce.com",
    "x.my.sfcrmproducts.cn",
    "x.my.salesforce.mil",
    "127.0.0.1",
    "[::1]",
  ])("%j", (typed) => {
    expect(() => readMyDomain(typed)).toThrow(manifest.engines[0]!.connection.hostReading.refusal);
  });
});

test("the manifest reads a host with the same pattern", () => {
  expect(manifest.engines[0]!.connection.hostReading.forms).toEqual([
    { pattern: { source: MY_DOMAIN.source, flags: "" }, host: "$1.my.salesforce.com" },
  ]);
});
