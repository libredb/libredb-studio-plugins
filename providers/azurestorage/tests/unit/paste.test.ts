/** The connection strings of the portal as the dialog's fields, and that no sentence holds a part of one. */
import { describe, expect, test } from "bun:test";
import { checkFunctionAnswer } from "@libredb/provider-sdk/calls";
import { azurePaste } from "../../src/paste";
import { KEY, SAS, SIGNATURE } from "../helpers/credentials";

const AZURE = `DefaultEndpointsProtocol=https;AccountName=myaccount;AccountKey=${KEY};EndpointSuffix=core.windows.net`;
const EMULATOR = `DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey=${KEY};BlobEndpoint=http://127.0.0.1:10000/devstoreaccount1;QueueEndpoint=http://127.0.0.1:10001/devstoreaccount1;TableEndpoint=http://127.0.0.1:10002/devstoreaccount1;`;
const WITH_SAS = `BlobEndpoint=https://myaccount.blob.core.windows.net/;QueueEndpoint=https://myaccount.queue.core.windows.net/;FileEndpoint=https://myaccount.file.core.windows.net/;TableEndpoint=https://myaccount.table.core.windows.net/;SharedAccessSignature=${SAS}`;

const read = (text: string) => {
  const reading = azurePaste(text);
  if (reading.outcome !== "read") throw new Error(JSON.stringify(reading));
  return reading;
};
const refused = (text: string) => {
  const reading = azurePaste(text);
  if (reading.outcome !== "refused") throw new Error(`was ${reading.outcome}`);
  expect(reading.discardPaste).toBeTrue();
  return reading.sentence;
};

describe("the text of the portal", () => {
  test("with a key", () => {
    expect(read(AZURE)).toEqual({
      outcome: "read",
      fields: {
        host: "myaccount.blob.core.windows.net",
        port: "443",
        authMethod: "key",
        password: KEY,
        sslMode: "verify-system",
      },
      notices: [],
      cautions: [],
    });
  });

  test("in another cloud, with other letters and blanks", () => {
    const text = AZURE.replace("core.windows.net", "core.usgovcloudapi.net").replace("AccountName", " accountNAME ");
    expect(read(text).fields.host).toBe("myaccount.blob.core.usgovcloudapi.net");
    expect(read(AZURE.replace(/;EndpointSuffix=.*/, "")).fields.host).toBe("myaccount.blob.core.windows.net");
  });

  test("with a SAS", () => {
    expect(read(WITH_SAS)).toEqual({
      outcome: "read",
      fields: {
        host: "myaccount.blob.core.windows.net",
        port: "443",
        authMethod: "sas",
        password: SAS,
        sslMode: "verify-system",
      },
      notices: [],
      cautions: [],
    });
  });

  test("with a SAS of one resource names it, or says that it is to be named", () => {
    const sas = (more: string) =>
      `BlobEndpoint=https://myaccount.blob.core.windows.net;SharedAccessSignature=sv=2021-12-02&sp=r&sig=c2ln${more}`;
    expect(read(sas("&tn=orders"))).toMatchObject({ fields: { database: "tables/orders" }, notices: [] });
    const container = read(sas("&sr=c"));
    expect(container.fields).not.toHaveProperty("database");
    expect(container.notices).toEqual([
      "This SAS is for one container, table or queue. Name it under Only this resource, such as containers/reports.",
    ]);
  });

  test("for an emulator", () => {
    expect(read(EMULATOR)).toEqual({
      outcome: "read",
      fields: {
        host: "127.0.0.1",
        port: "10000",
        account: "devstoreaccount1",
        authMethod: "key",
        password: KEY,
        sslMode: "disable",
      },
      notices: [],
      cautions: [],
    });
    expect(read(EMULATOR.replaceAll("http", "https").replaceAll("127.0.0.1", "[::1]")).fields).toMatchObject({
      host: "[::1]",
      sslMode: "verify-system",
    });
  });

  test("that is the short one of the emulator asks for its key", () => {
    expect(read("UseDevelopmentStorage=true")).toEqual({
      outcome: "read",
      fields: { host: "localhost", port: "10000", authMethod: "key", sslMode: "disable" },
      notices: ["Enter the development key Microsoft publishes for Azurite."],
      cautions: [],
    });
  });

  test("says what it did not take", () => {
    expect(read(AZURE.replace("https", "http"))).toMatchObject({
      fields: { port: "443", sslMode: "verify-system" },
      cautions: ["The text asks for HTTP. An address in Azure is read over TLS, with its certificate checked."],
    });
    expect(read(`${AZURE};Another=1`).cautions).toEqual(["A part of the text is not known here and was not applied."]);
    expect(read(AZURE.replace(/;AccountKey=[^;]*/, ""))).toMatchObject({
      fields: { authMethod: "key" },
      notices: ["The text holds no key and no SAS. Enter one."],
    });
  });
});

const APART =
  "The addresses of the three services do not belong together. Fill in the fields by hand. Nothing was applied.";

describe("a text that is not read", () => {
  test.each([
    ["an address for queues elsewhere", EMULATOR.replace("10001", "20001"), APART],
    ["tables of another account", WITH_SAS.replace("myaccount.table", "another.table"), APART],
    ["tables over another scheme", WITH_SAS.replace("https://myaccount.table", "http://myaccount.table"), APART],
    ["an account that is another", `${WITH_SAS};AccountName=another`, APART],
    ["a name of its own", AZURE.replace("DefaultEndpointsProtocol", "BlobEndpoint=https://cdn.example.com;X"), APART],
    ["no address", "BlobEndpoint=nowhere;AccountKey=x", APART],
    ["a file", "BlobEndpoint=file:///etc;AccountKey=x", APART],
    [
      "no account",
      `DefaultEndpointsProtocol=https;AccountKey=${KEY}`,
      "The text names no account. Fill in the fields by hand. Nothing was applied.",
    ],
    ["a part twice", `${AZURE};AccountKey=x`, "The text names one of its parts twice. Nothing was applied."],
    [
      "a key that is none",
      AZURE.replace(KEY, "c2hvcnQ="),
      "Account key is base64 text, as the portal shows it under Access keys. Nothing was sent.",
    ],
  ])("%s", (_what, text, sentence) => {
    expect(refused(text)).toBe(sentence);
  });

  test("names no account of Azure that is none", () => {
    expect(refused(AZURE.replace("myaccount", "My_Account"))).not.toContain("My_Account");
  });

  test("is another reader's where it is none of these", () => {
    for (const text of ["", "https://myaccount.blob.core.windows.net", "AccountKey=x", "UseDevelopmentStorage=false"]) {
      expect(azurePaste(text)).toEqual({ outcome: "unclaimed" });
    }
  });
});

test("no sentence holds a part of the secret, and the SDK takes every reading", () => {
  const texts = [
    AZURE,
    EMULATOR,
    WITH_SAS,
    `${AZURE};AccountKey=x`,
    AZURE.replace(KEY, `${KEY}x`),
    `${WITH_SAS}&x=${KEY}`,
  ];
  for (const text of texts) {
    const reading = azurePaste(text);
    expect(checkFunctionAnswer("/connection/connectionString/paste/reader", reading, [text])).toMatchObject({
      kind: "read",
    });
    const sentences = reading.outcome === "read" ? [...reading.notices, ...reading.cautions] : JSON.stringify(reading);
    expect(String(sentences)).not.toContain(KEY.slice(0, 12));
    expect(String(sentences)).not.toContain(SIGNATURE.slice(0, 12));
  }
});
