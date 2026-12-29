/** Which hosts a token may be sent to: Databricks' own, and no other however it is spelled. */
import { describe, expect, test } from "bun:test";
import { DatabricksError } from "../../src/errors";
import { readWorkspaceHost } from "../../src/workspace-host";

function refusal(typed: string): string {
  try {
    readWorkspaceHost(typed);
  } catch (error) {
    if (!(error instanceof DatabricksError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error(`${typed} was taken`);
}

describe("a workspace's host", () => {
  test.each([
    "dbc-a1b2c3d4-e5f6.cloud.databricks.com",
    "example.cloud.databricks.com",
    "example.cloud.databricks.us",
    "example.cloud.databricks.mil",
    "adb-1234567890123456.7.azuredatabricks.net",
    "adb-1234567890123456.7.databricks.azure.us",
    "adb-1234567890123456.7.databricks.azure.cn",
    "1234567890123456.7.gcp.databricks.com",
    "example.databricks.com",
  ])("%s is taken", (host) => {
    expect(readWorkspaceHost(host)).toEqual({ host });
  });

  test.each([
    ["https://example.cloud.databricks.com", undefined],
    ["https://example.cloud.databricks.com/", undefined],
    ["example.cloud.databricks.com:443", undefined],
    ["HTTPS://Example.Cloud.Databricks.com:443/", undefined],
    ["  example.cloud.databricks.com  ", undefined],
    ["https://example.cloud.databricks.com/?o=42", "42"],
    ["https://example.cloud.databricks.com?o=42", "42"],
    ["example.cloud.databricks.com/?o=42", "42"],
  ])("%s is read down to its host", (typed, workspaceId) => {
    expect(readWorkspaceHost(typed)).toEqual({
      host: "example.cloud.databricks.com",
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
  });
});

describe("another host", () => {
  test.each([
    "evil-cloud.databricks.com.example.org",
    "example.org",
    "databricks.com",
    "cloud.databricks.com",
    "gcp.databricks.com",
    "azuredatabricks.net",
    ".azuredatabricks.net",
    "xazuredatabricks.net",
    "a.b.databricks.com",
    "example.databricksapps.com",
    "example.cloud.databricks.com@example.org",
    "user@example.cloud.databricks.com",
    "example.org/example.cloud.databricks.com",
    "example.org#.cloud.databricks.com",
    "example.org?.cloud.databricks.com",
    "example.org\\.cloud.databricks.com",
    "example%2eorg.cloud.databricks.com",
    "example.org%2f.cloud.databricks.com",
    "example.cloud.databricks.com.",
    "example..cloud.databricks.com",
    "-example.cloud.databricks.com",
    "example-.cloud.databricks.com",
    "example.cloud.databricks.com:8443",
    "http://example.cloud.databricks.com",
    "ftp://example.cloud.databricks.com",
    "exаmple.cloud.databricks.com",
    "example.cloud.databricks。com",
    "exam ple.cloud.databricks.com",
    "example.org\n.cloud.databricks.com",
    "example.org\0.cloud.databricks.com",
    "127.0.0.1",
    "[::1]",
    "localhost",
    "https://example.cloud.databricks.com/sql/editor",
    "https://example.cloud.databricks.com/?o=42&x=1",
    "https://example.cloud.databricks.com/?o=x",
    `${"a".repeat(64)}.cloud.databricks.com`,
    `${"a.".repeat(120)}cloud.databricks.com`,
  ])("%j is refused", (typed) => {
    const said = refusal(typed);
    expect(said).toContain("Copy Server hostname from the Connection details");
    expect(said).toEndWith("Nothing was sent.");
  });

  test("an account's console is refused by its name", () => {
    for (const host of [
      "accounts.cloud.databricks.com",
      "accounts.azuredatabricks.net",
      "accounts.gcp.databricks.com",
      "accounts.cloud.databricks.us",
      "accounts.databricks.com",
      "ACCOUNTS.cloud.databricks.com",
    ]) {
      expect(refusal(host)).toBe(
        "This is the address of the account console. Use the one of the workspace. Nothing was sent.",
      );
    }
  });

  test.each(["docs", "www", "community", "cloud", "gcp"])("%s.databricks.com is no workspace", (name) => {
    expect(refusal(`${name}.databricks.com`)).toContain("no address of a Databricks workspace");
  });

  test("nothing typed is asked for", () => {
    expect(refusal("")).toBe(
      "Enter Server hostname: it stands under Connection details of the SQL warehouse. Nothing was sent.",
    );
  });
});
