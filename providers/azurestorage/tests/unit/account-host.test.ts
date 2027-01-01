/** The address in Host: the account it names, and the three addresses it stands for. */
import { describe, expect, test } from "bun:test";
import { readAccountHost } from "../../src/account-host";

const read = (host: string, port?: number, account?: string) => readAccountHost({ host, port, account });
const hosts = (host: string, port?: number, account?: string) => {
  const { blob, queue, table } = read(host, port, account).hosts;
  return [blob, queue, table].map((each) => `${each.host}:${each.port}`);
};

describe("an address in Azure", () => {
  test.each([
    ["core.windows.net", "login.microsoftonline.com"],
    ["core.usgovcloudapi.net", "login.microsoftonline.us"],
    ["core.chinacloudapi.cn", "login.partner.microsoftonline.cn"],
    ["core.sovcloud-api.fr", "login.sovcloud-identity.fr"],
    ["core.sovcloud-api.de", "login.sovcloud-identity.de"],
  ])("under %s has its services beside it and its tokens from %s", (suffix, authority) => {
    for (const service of ["blob", "queue", "table", "dfs"]) {
      const found = read(`reports1.${service}.${suffix}`);
      expect(found).toMatchObject({ account: "reports1", basePath: "", emulator: false, authority });
      expect(hosts(`reports1.${service}.${suffix}`)).toEqual([
        `reports1.blob.${suffix}:443`,
        `reports1.queue.${suffix}:443`,
        `reports1.table.${suffix}:443`,
      ]);
    }
  });

  test("is read whatever its letters, with the root's dot and on another port", () => {
    expect(hosts("Reports1.Blob.Core.Windows.Net.", 8443)).toEqual([
      "reports1.blob.core.windows.net:8443",
      "reports1.queue.core.windows.net:8443",
      "reports1.table.core.windows.net:8443",
    ]);
  });

  test("of the secondary region is signed for the account alone", () => {
    expect(read("reports1-secondary.blob.core.windows.net").account).toBe("reports1");
    expect(hosts("reports1-secondary.blob.core.windows.net")[2]).toBe("reports1-secondary.table.core.windows.net:443");
  });

  test("with a DNS zone keeps the zone", () => {
    const found = read("reports1.z12.blob.storage.azure.net");
    expect(found).toMatchObject({ account: "reports1", emulator: false, authority: "login.microsoftonline.com" });
    expect(hosts("reports1.z12.blob.storage.azure.net")[1]).toBe("reports1.z12.queue.storage.azure.net:443");
  });
});

describe("any other host is an emulator", () => {
  test.each([
    ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "[::1]"],
    ["azurite", "azurite"],
    ["storage.example.com", "storage.example.com"],
  ])("%s has its account in the path and its services on three ports", (host, written) => {
    expect(read(host)).toMatchObject({ account: "devstoreaccount1", basePath: "/devstoreaccount1", emulator: true });
    expect(hosts(host)).toEqual([`${written}:10000`, `${written}:10001`, `${written}:10002`]);
    expect(hosts(host, 20000, "other1")).toEqual([`${written}:20000`, `${written}:20001`, `${written}:20002`]);
    expect(read(host, 20000, "other1").basePath).toBe("/other1");
  });

  test("leaves room for the two ports after Port", () => {
    expect(hosts("localhost", 65_533)[2]).toBe("localhost:65535");
    expect(() => read("localhost", 65_534)).toThrow(
      "Port is at most 65533 here: queues and tables are read on the two ports after it. Nothing was sent.",
    );
  });
});

describe("what is refused before anything is dialled", () => {
  const UNKNOWN =
    "This looks like an address of Azure Storage in a cloud this version does not know. It knows core.windows.net, core.usgovcloudapi.net, core.chinacloudapi.cn, core.sovcloud-api.fr and core.sovcloud-api.de. Nothing was sent.";
  const ADDRESS = "Enter the account's address for blobs, such as myaccount.blob.core.windows.net. Nothing was sent.";
  const FORM = "The account in Host is not 3 to 24 lower-case letters and digits. Nothing was sent.";
  test.each([
    [
      "reports1.privatelink.blob.core.windows.net",
      "Enter the account's usual address without privatelink, such as reports1.blob.core.windows.net: inside the network it leads to the private endpoint. Nothing was sent.",
    ],
    [
      "reports1.file.core.windows.net",
      "This address is the account's file share. Enter its address for blobs, such as reports1.blob.core.windows.net. Nothing was sent.",
    ],
    [
      "reports1.web.core.usgovcloudapi.net",
      "This address is the account's website. Enter its address for blobs, such as reports1.blob.core.usgovcloudapi.net. Nothing was sent.",
    ],
    ["reports1.blob.core.cloud.example", UNKNOWN],
    ["reports1.z1.table.cloud.example", UNKNOWN],
    ["re-ports.blob.core.windows.net", FORM],
    ["ab.blob.core.windows.net", FORM],
    ["reports1.core.windows.net", ADDRESS],
    ["blob.core.windows.net", ADDRESS],
    ["a.b.c.blob.core.windows.net", ADDRESS],
    ["core.windows.net", ADDRESS],
  ])("%s", (host, sentence) => {
    expect(() => read(host)).toThrow(sentence);
  });

  test("an account name beside an address that names one", () => {
    expect(() => read("reports1.blob.core.windows.net", 443, "other1")).toThrow(
      "Host names the account reports1. Clear Account name. Nothing was sent.",
    );
  });

  test("an account name of another form", () => {
    expect(() => read("localhost", 10_000, "Not-One")).toThrow(
      "Account name is 3 to 24 lower-case letters and digits. Nothing was sent.",
    );
  });
});
