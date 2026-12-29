/** What a pasted address of a warehouse fills in, and what it is refused for without a word of it being repeated. */
import { describe, expect, test } from "bun:test";
import type { PasteReading } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { pasteReader } from "../../src/paste";
import { CLIENT_ID, CLIENT_SECRET, HOST, TOKEN, WAREHOUSE_ID } from "../helpers/credentials";

const PATH = `/sql/1.0/warehouses/${WAREHOUSE_ID}`;

function readOf(text: string): Extract<PasteReading, { outcome: "read" }> {
  const reading = pasteReader(text);
  if (reading.outcome !== "read") throw new Error(`not read: ${JSON.stringify(reading)}`);
  return reading;
}

describe("the JDBC URL of the warehouse's page", () => {
  const url = `jdbc:databricks://${HOST}:443/default;transportMode=http;ssl=1;AuthMech=3;httpPath=${PATH};`;

  test("fills the host and the warehouse", () => {
    expect(pasteReader(url)).toEqual({
      outcome: "read",
      fields: { host: HOST, warehouse: PATH, authMethod: "token" },
      notices: [],
      cautions: [],
    });
  });

  test("fills the catalog and the schema, from the path as well", () => {
    expect(readOf(`${url}ConnCatalog=main;ConnSchema=sales`).fields).toMatchObject({
      database: "main",
      schema: "sales",
    });
    expect(readOf(`${url.replace("/default", "/sales")}ConnCatalog=main`).fields).toMatchObject({ schema: "sales" });
  });

  test("a schema without a catalog is not applied, and said so", () => {
    const { fields, cautions } = readOf(`${url}ConnSchema=sales`);
    expect(fields).not.toHaveProperty("schema");
    expect(cautions.join()).toContain("without a catalog");
  });

  test("fills a token", () => {
    const { fields } = readOf(`${url}UID=token;PWD=${TOKEN}`);
    expect(fields).toMatchObject({ authMethod: "token", password: TOKEN });
    expect(fields).not.toHaveProperty("user");
    expect(readOf(`${url};pwd=${TOKEN}`).fields.password).toBe(TOKEN);
    expect(
      readOf(`jdbc:databricks://${HOST};httpPath=${PATH};AuthMech=11;Auth_Flow=0;Auth_AccessToken=${TOKEN}`).fields,
    ).toMatchObject({ authMethod: "token", password: TOKEN });
  });

  test("the place the page leaves for the token is not taken for one", () => {
    expect(readOf(`${url}UID=token;PWD=<personal-access-token>`).fields).not.toHaveProperty("password");
  });

  test("fills a service principal", () => {
    const pasted = `jdbc:databricks://${HOST}:443;httpPath=${PATH};AuthMech=11;Auth_Flow=1;OAuth2ClientId=${CLIENT_ID};OAuth2Secret=${CLIENT_SECRET}`;
    const { fields, cautions } = readOf(pasted);
    expect(fields).toEqual({
      host: HOST,
      warehouse: PATH,
      authMethod: "oauth",
      user: CLIENT_ID,
      password: CLIENT_SECRET,
    });
    expect(cautions).toEqual([]);
    expect(readConnectionOptions({ connection: fields }).signIn.kind).toBe("oauth");
  });

  test("a sign-in the package has not is said", () => {
    expect(readOf(`jdbc:databricks://${HOST};httpPath=${PATH};AuthMech=11;Auth_Flow=2`).cautions.join()).toContain(
      "browser",
    );
    const user = readOf(`${url}UID=somebody;PWD=a-password`);
    expect(user.fields).not.toHaveProperty("password");
    expect(user.cautions.join()).toContain("user name and a password");
  });

  test("names what it does not apply, and counts what it does not know", () => {
    const { cautions } = readOf(`${url}UseNativeQuery=1;ProxyHost=proxy.example.org;Somebody=${TOKEN};${TOKEN}`);
    expect(cautions).toEqual(["Not applied: UseNativeQuery, ProxyHost, and 2 others."]);
    expect(readOf(`${url.replace("ssl=1", "ssl=0")}`).cautions.join()).toContain("TLS");
  });

  test("the older scheme is read on a host of Databricks and left to its own reader on another", () => {
    expect(readOf(url.replace("jdbc:databricks", "jdbc:spark")).fields.host).toBe(HOST);
    expect(pasteReader("jdbc:spark://spark.example.org:10000/default")).toEqual({ outcome: "unclaimed" });
  });
});

test("the address of a browser is not this reader's", () => {
  expect(pasteReader(`https://${HOST}/sql/editor/abc?o=42`)).toEqual({ outcome: "unclaimed" });
});

test("the URL of a Python program fills the same fields", () => {
  const url = `databricks://token:${TOKEN}@${HOST}:443?http_path=${encodeURIComponent(PATH)}&catalog=main&schema=my%20sales`;
  expect(readOf(url)).toEqual({
    outcome: "read",
    fields: { host: HOST, warehouse: PATH, authMethod: "token", password: TOKEN, database: "main", schema: "my sales" },
    notices: [],
    cautions: [],
  });
});

describe("a paste that is refused", () => {
  const refused = [
    `jdbc:databricks://example.org:443;PWD=${TOKEN}`,
    `databricks://token:${TOKEN}@example.org?http_path=${PATH}`,
    `jdbc:databricks://${HOST}:8443;PWD=${TOKEN}`,
    `jdbc:databricks://${HOST};httpPath=/sql/protocolv1/o/42/abc;PWD=${TOKEN}`,
    `jdbc:databricks://${HOST};httpPath=${TOKEN}`,
    `databricks://token:${TOKEN}@${HOST}@example.org`,
    `jdbc:databricks://${HOST};httpPath=${PATH};PWD=a b ${TOKEN}`,
    `jdbc:databricks://${HOST};httpPath=${PATH}?o=1;o=2;ConnCatalog=${"x".repeat(300)}`,
  ];

  test.each(refused)("%s", (text) => {
    const reading = pasteReader(text);
    if (reading.outcome !== "refused") throw new Error(JSON.stringify(reading));
    expect(reading.discardPaste).toBe(true);
    expect(reading.sentence).not.toContain(TOKEN);
    expect(reading.sentence).not.toContain("example.org");
  });
});

test("a long text ends at once", () => {
  const started = performance.now();
  pasteReader(`jdbc:databricks://${HOST};${";=".repeat(8_000)}`);
  pasteReader(`databricks://${"%".repeat(16_000)}`);
  expect(performance.now() - started).toBeLessThan(500);
});
