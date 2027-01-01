/** The fields as the client dials them, and every refusal before a socket. */
import { describe, expect, test } from "bun:test";
import type { ConnectionFieldValues, TlsSettings } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { CLIENT_SECRET, ID, KEY, KEY_FIELDS, SAS, SIGNATURE, TOKEN } from "../helpers/credentials";

const AZURE = { host: "reports1.blob.core.windows.net" };
const CHECKED: TlsSettings = { mode: "verify-system" };
const read = (connection: Record<string, unknown>, tls?: TlsSettings) =>
  readConnectionOptions({ connection: connection as ConnectionFieldValues, tls });
const refusal = (connection: Record<string, unknown>, tls?: TlsSettings): string => {
  try {
    read(connection, tls);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("the three services", () => {
  test("of Azure are each checked against their own name", () => {
    const { services, emulator, account } = read({ ...AZURE, ...KEY_FIELDS }, { mode: "verify-full", caCert: "ca" });
    expect([emulator, account]).toEqual([false, "reports1"]);
    for (const service of ["blob", "queue", "table"] as const) {
      const host = `reports1.${service}.core.windows.net`;
      expect(services[service]).toEqual({
        origin: { scheme: "https", host, port: 443 },
        tls: { rejectUnauthorized: true, identity: host, ca: Buffer.from("ca") },
      });
    }
  });

  test("of an emulator are on three ports, in the clear on this machine", () => {
    const { services, basePath, emulator } = read({ host: "::1", port: 10_000, ...KEY_FIELDS }, { mode: "disable" });
    expect([emulator, basePath]).toEqual([true, "/devstoreaccount1"]);
    expect(services.queue).toEqual({ origin: { scheme: "http", host: "[::1]", port: 10_001 }, tls: null });
  });

  test("of an emulator over TLS name an IPv6 address without its brackets", () => {
    const { services } = read({ host: "::1", port: 10_000, ...KEY_FIELDS }, { mode: "require" });
    expect(services.table.tls).toEqual({ rejectUnauthorized: false, identity: "::1" });
  });
});

describe("TLS", () => {
  const UNCHECKED =
    "An address in Azure is reached over TLS with its certificate checked. Choose SSL mode verify-system. Nothing was sent.";
  test.each<TlsSettings | undefined>([
    undefined,
    { mode: "disable" },
    { mode: "require" },
    { mode: "verify-full", rejectUnauthorized: false },
  ])("of an address in Azure checks the certificate: %j", (tls) => {
    expect(refusal({ ...AZURE, ...KEY_FIELDS, allowInsecureAuth: true }, tls)).toBe(UNCHECKED);
  });

  test("is asked for at another machine, or consent", () => {
    const remote = { host: "azurite", port: 10_000, ...KEY_FIELDS };
    expect(refusal(remote)).toBe(
      "Names, data and a SAS would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, or tick Connect without TLS. Nothing was sent.",
    );
    expect(read({ ...remote, allowInsecureAuth: true }).services.blob.tls).toBeNull();
    expect(read(remote, { mode: "require" }).services.blob.origin.scheme).toBe("https");
  });

  test("is the only way a token is sent", () => {
    const fields = { host: "localhost", authMethod: "token", password: TOKEN, allowInsecureAuth: true };
    expect(refusal(fields)).toBe(
      "An access token is sent over TLS alone. Choose an SSL mode under SSL / TLS. Nothing was sent.",
    );
    expect(read(fields, { mode: "verify-full" }).signIn).toEqual({ method: "token", token: TOKEN });
  });

  test("takes its modes and a whole pair of a client", () => {
    expect(refusal({ host: "localhost", ...KEY_FIELDS }, { mode: "other" as never })).toStartWith("Invalid ssl.mode");
    expect(refusal({ host: "localhost", ...KEY_FIELDS }, { mode: "require", clientCert: "x" })).toStartWith(
      "Invalid ssl.clientCert and ssl.clientKey",
    );
  });
});

describe("the sign-in", () => {
  const LOCAL = { host: "localhost" };

  test("is an account key where none is chosen", () => {
    for (const authMethod of [undefined, "", "key"]) {
      expect(read({ ...LOCAL, ...KEY_FIELDS, authMethod }).signIn).toEqual({
        method: "key",
        key: Buffer.from(KEY, "base64"),
      });
    }
    expect(refusal({ ...LOCAL, ...KEY_FIELDS, authMethod: "basic" })).toBe(
      "Sign-in is key, sas, application or token. Nothing was sent.",
    );
  });

  const NO_SECRET =
    "Enter what the sign-in takes: the account key, the SAS token, the client secret or the access token. Nothing was sent.";
  const SECRET_FORM =
    "Key, SAS, secret or token holds white space, a character that is not ASCII, or more than 8,192 characters: paste the text alone. Nothing was sent.";
  test.each([
    [undefined, NO_SECRET],
    ["", NO_SECRET],
    [`${KEY}\n`, SECRET_FORM],
    ["ü", SECRET_FORM],
    ["a".repeat(8_193), SECRET_FORM],
  ])("holds a secret that is one text: %j", (password, sentence) => {
    expect(refusal({ ...LOCAL, password })).toBe(sentence);
  });

  const KEY_FORM = "Account key is base64 text, as the portal shows it under Access keys. Nothing was sent.";
  test.each([
    ["hello", KEY_FORM],
    [Buffer.alloc(31).toString("base64"), KEY_FORM],
    [Buffer.alloc(257).toString("base64"), KEY_FORM],
    [KEY.replace("==", ""), KEY_FORM],
    [KEY.replace("==", "=="), undefined],
  ])("by key takes the key's own text: %s", (password, sentence) => {
    if (sentence === undefined) expect(read({ ...LOCAL, password }).signIn.method).toBe("key");
    else expect(refusal({ ...LOCAL, password })).toBe(sentence);
  });

  test.each([SAS, `?${SAS}`, `se=2099-01-01&sig=x`])("by key names a SAS for what it is: %s", (password) => {
    expect(refusal({ ...LOCAL, password })).toBe(
      "This is a SAS and not an account key. Choose SAS token under Sign-in. Nothing was sent.",
    );
  });

  test("by SAS keeps what the SAS says", () => {
    expect(read({ ...LOCAL, authMethod: "sas", password: SAS }).signIn).toMatchObject({
      method: "sas",
      sas: { permissions: "rl" },
    });
  });

  const application = { authMethod: "application", user: ID, tenantId: ID, password: CLIENT_SECRET };
  test("by application has its authority from the address", () => {
    expect(read({ ...AZURE, ...application }, CHECKED).signIn).toEqual({
      method: "application",
      authority: "login.microsoftonline.com",
      tenantId: ID,
      clientId: ID,
      secret: CLIENT_SECRET,
    });
  });

  test.each([
    [
      { ...LOCAL, ...application },
      "An Entra application signs in at an address in Azure. For Azurite use an account key. Nothing was sent.",
    ],
    [
      { ...AZURE, ...application, user: "" },
      "Enter Client ID: the application (client) ID of the app registration. Nothing was sent.",
    ],
    [
      { ...AZURE, ...application, tenantId: undefined },
      "Enter Tenant ID: the directory (tenant) ID of the app registration. Nothing was sent.",
    ],
    [
      { ...AZURE, ...application, user: "my-app" },
      "Client ID is an ID such as 00000000-0000-0000-0000-000000000000. Nothing was sent.",
    ],
    [
      { ...AZURE, ...application, tenantId: "contoso.example" },
      "Tenant ID is an ID such as 00000000-0000-0000-0000-000000000000. Nothing was sent.",
    ],
  ])("by application: %#", (fields, sentence) => {
    expect(refusal(fields, CHECKED)).toBe(sentence);
  });

  test("does not read the fields of an application for another", () => {
    const saved = { user: "left behind", tenantId: "left behind" };
    expect(read({ ...LOCAL, ...KEY_FIELDS, ...saved }).signIn.method).toBe("key");
  });

  test.each(["x", "a.b", "a.b.c.d", "a..c", "a.b!.c", `${"a".repeat(8_180)}.b.c.d`, `${"a".repeat(8_183)}.b.c`])(
    "by token takes the form of one: %#",
    (password) => {
      expect(refusal({ ...AZURE, authMethod: "token", password }, CHECKED)).toBe(
        "This is no access token. `az account get-access-token --resource https://storage.azure.com/ --query accessToken -o tsv` prints one. Nothing was sent.",
      );
    },
  );
});

describe("Only this resource", () => {
  const LOCAL = { host: "localhost", ...KEY_FIELDS };
  test.each([
    ["containers/$web", { kind: "container", name: "$web" }],
    ["tables/Orders2", { kind: "table", name: "Orders2" }],
    ["queues/jobs", { kind: "queue", name: "jobs" }],
    ["", undefined],
  ])("%s", (database, only) => {
    expect(read({ ...LOCAL, database }).only).toEqual(only as never);
  });

  test.each(["reports", "containers/", "containers/a/b", "tables/a-b", "queues/Jobs", "blobs/a", "containers/a b"])(
    "is refused in another form: %s",
    (database) => {
      expect(refusal({ ...LOCAL, database })).toBe(
        "Only this resource is containers/, tables/ or queues/ and one name of at most 63 letters, digits and hyphens. Nothing was sent.",
      );
    },
  );
});

test("the secret is known in each form a text of the server could hold", () => {
  const { secretForms } = read({ host: "localhost", authMethod: "sas", password: SAS });
  const escaped = encodeURIComponent(SIGNATURE);
  const small = escaped.replaceAll(/%../g, (escape) => escape.toLowerCase());
  expect(small).not.toBe(escaped);
  for (const form of [SIGNATURE, escaped, small, encodeURIComponent(escaped), encodeURIComponent(small)]) {
    expect(secretForms).toContain(form);
  }
  expect(read({ host: "localhost", ...KEY_FIELDS }).secretForms).toContain(KEY);
});
