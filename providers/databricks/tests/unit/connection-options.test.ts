/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import { readConnectionOptions } from "../../src/connection-options";
import { DatabricksError } from "../../src/errors";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  HOST,
  PRINCIPAL_FIELDS,
  TOKEN,
  TOKEN_FIELDS,
  WAREHOUSE_ID,
} from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (fields: Fields, of: Fields = TOKEN_FIELDS) => readConnectionOptions({ connection: { ...of, ...fields } });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof DatabricksError)) throw error;
    expect(error.kind).toBe("config");
    expect(error.message).toEndWith("Nothing was sent.");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the address", () => {
  test("is HTTPS with a checked certificate, whatever the connection says of TLS", () => {
    for (const mode of ["disable", "require", "verify-ca"] as const) {
      const input = { connection: TOKEN_FIELDS, tls: { mode, rejectUnauthorized: false } };
      expect(readConnectionOptions(input)).toMatchObject({
        origin: { scheme: "https", host: HOST, port: 443 },
        tls: { rejectUnauthorized: true, identity: HOST },
      });
    }
  });

  test("is Databricks' own", () => {
    expect(refusal({ host: "example.org" })).toContain("no address of a Databricks workspace");
  });

  test("names the warehouse", () => {
    expect(read({}).warehouseId).toBe(WAREHOUSE_ID);
    expect(read({ warehouse: `/sql/1.0/warehouses/${WAREHOUSE_ID}` }).warehouseId).toBe(WAREHOUSE_ID);
    expect(refusal({ warehouse: "" })).toContain("Warehouse ID or HTTP path");
  });
});

describe("the workspace's number", () => {
  test("comes from its field, the host or the path", () => {
    expect(read({}).workspaceId).toBeUndefined();
    expect(read({ workspaceId: "42" }).workspaceId).toBe("42");
    expect(read({ host: `https://${HOST}/?o=42` }).workspaceId).toBe("42");
    expect(read({ warehouse: `/sql/1.0/warehouses/${WAREHOUSE_ID}?o=42` }).workspaceId).toBe("42");
    expect(read({ workspaceId: "42", host: `https://${HOST}/?o=42` }).workspaceId).toBe("42");
  });

  test("two that differ are refused", () => {
    expect(refusal({ workspaceId: "42", host: `https://${HOST}/?o=43` })).toContain("two different workspaces");
    expect(refusal({ host: `${HOST}?o=43`, warehouse: `/sql/1.0/warehouses/${WAREHOUSE_ID}?o=42` })).toContain(
      "two different workspaces",
    );
  });

  test.each(["x", "4 2", "1".repeat(21), "-1"])("%j is no number of a workspace", (workspaceId) => {
    expect(refusal({ workspaceId })).toContain("Workspace ID");
  });

  test("an address the workspaces of an account share needs it", () => {
    expect(refusal({ host: "example.databricks.com" })).toContain("Enter Workspace ID");
    expect(read({ host: "example.databricks.com", workspaceId: "42" }).workspaceId).toBe("42");
  });
});

describe("the sign-in", () => {
  test("is a token where nothing is said", () => {
    expect(read({}).signIn).toEqual({ kind: "token", token: TOKEN });
    expect(read({ authMethod: "" }).signIn.kind).toBe("token");
    expect(read({ authMethod: "token" }).signIn.kind).toBe("token");
  });

  test("a service principal has an ID and a secret", () => {
    expect(read({}, PRINCIPAL_FIELDS).signIn).toEqual({ kind: "oauth", id: CLIENT_ID, secret: CLIENT_SECRET });
    expect(refusal({ user: "" }, PRINCIPAL_FIELDS)).toContain("Client ID");
    expect(refusal({ password: "" }, PRINCIPAL_FIELDS)).toContain("client secret");
  });

  test("a client ID beside a token is refused: the field does not show then", () => {
    expect(refusal({ user: "somebody" })).toContain("Sign-in");
  });

  test("another way is refused", () => {
    expect(refusal({ authMethod: "browser" })).toContain("Sign-in");
  });

  test.each(["a b", "line\n", "é", "t".repeat(4_097)])("a credential of another form is not repeated", (password) => {
    for (const of of [TOKEN_FIELDS, PRINCIPAL_FIELDS]) expect(refusal({ password }, of)).not.toContain(password);
  });

  test.each(["a:b", "a b", "é", "x".repeat(257)])("a client ID of another form: %j", (user) => {
    expect(refusal({ user }, PRINCIPAL_FIELDS)).toContain("Client ID");
  });

  test("nothing typed is asked for", () => {
    expect(refusal({ password: "" })).toContain("Token or client secret");
  });

  test("every form of a credential is searched for in a server's text", () => {
    expect(read({}).secretForms).toEqual(expect.arrayContaining([TOKEN, encodeURIComponent(TOKEN)]));
    const forms = read({}, PRINCIPAL_FIELDS).secretForms;
    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64").replace(/=+$/, "");
    expect(forms).toEqual(expect.arrayContaining([CLIENT_SECRET, basic]));
    expect(forms).not.toContain(CLIENT_ID);
  });
});

describe("the names a statement starts with", () => {
  test("are left out where nothing is typed", () => {
    expect(read({})).toMatchObject({ catalog: undefined, schema: undefined });
    expect(read({ database: "main", schema: "sales" })).toMatchObject({ catalog: "main", schema: "sales" });
  });

  test("a schema needs a catalog", () => {
    expect(refusal({ schema: "sales" })).toContain("Catalog");
  });

  test.each(["a\0", "x".repeat(256), "a\nb"])("%j is no name", (name) => {
    expect(refusal({ database: name })).toContain("Catalog");
    expect(refusal({ database: "main", schema: name })).toContain("Schema");
  });
});
