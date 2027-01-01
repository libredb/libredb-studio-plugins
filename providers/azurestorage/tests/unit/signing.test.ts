/**
 * The two texts that are signed with an account key, against the forms Microsoft's documentation on Shared Key gives,
 * and what each sign-in adds to a request.
 */
import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { SigningInput } from "@libredb/provider-sdk/net";
import { createSigner, textToSign } from "../../src/signing";
import { ACCOUNT, KEY } from "../helpers/credentials";

const DATE = "Fri, 26 Jun 2026 23:39:12 GMT";
const input = (of: Partial<SigningInput>): SigningInput => ({
  method: "GET",
  host: "myaccount.blob.core.windows.net",
  path: "/",
  query: "",
  headers: { "x-ms-version": "2021-12-02", host: "ignored", "accept-encoding": "identity" },
  body: "",
  ...of,
});

describe("blobs and queues", () => {
  test("a list names its parameters by name, decoded, whatever their order", () => {
    const query = "restype=container&comp=list&prefix=a%20b%2F%2B&marker=1%218%21U21pdGg-&include=snapshots%2Cmetadata";
    expect(textToSign("blob", "myaccount", input({ path: "/mycontainer", query }), DATE)).toBe(
      [
        "GET",
        ..."\n\n\n\n\n\n\n\n\n\n".split("\n"),
        `x-ms-date:${DATE}`,
        "x-ms-version:2021-12-02",
        "/myaccount/mycontainer",
        "comp:list",
        "include:snapshots,metadata",
        "marker:1!8!U21pdGg-",
        "prefix:a b/+",
        "restype:container",
      ].join("\n"),
    );
  });

  test("a range is a header line, and If-Match has the ninth", () => {
    const headers = { "x-ms-version": "2021-12-02", "x-ms-range": "bytes=0-9", "if-match": '"0x8"' };
    const lines = textToSign("blob", "myaccount", input({ path: "/c/a%20b", headers }), DATE).split("\n");
    expect(lines[8]).toBe('"0x8"');
    expect(lines.slice(1, 12).filter((line) => line !== "")).toEqual(['"0x8"']);
    expect(lines.slice(12)).toEqual([
      `x-ms-date:${DATE}`,
      "x-ms-range:bytes=0-9",
      "x-ms-version:2021-12-02",
      "/myaccount/c/a%20b",
    ]);
  });

  test("the path is signed as it is sent, so the emulator's account stands twice", () => {
    const signed = textToSign("queue", ACCOUNT, input({ method: "HEAD", path: `/${ACCOUNT}/%24root` }), DATE);
    expect(signed).toStartWith("HEAD\n");
    expect(signed).toEndWith(`\n/${ACCOUNT}/${ACCOUNT}/%24root`);
  });
});

test("tables sign the verb, the date and the path, and no parameter", () => {
  const query = "%24filter=RowKey%20eq%20%27a%27&%24top=5";
  expect(textToSign("table", "myaccount", input({ path: "/orders()", query }), DATE)).toBe(
    `GET\n\n\n${DATE}\n/myaccount/orders()`,
  );
});

describe("the signer", () => {
  const at = Date.parse(DATE);

  test("of a key signs with the decoded key, at the moment it is asked", () => {
    let now = at;
    const signer = createSigner(
      "blob",
      ACCOUNT,
      { method: "key", key: Buffer.from(KEY, "base64") },
      { clock: () => now },
    );
    expect(signer.headerNames).toEqual(["authorization", "x-ms-date"]);
    const mac = (date: string) =>
      createHmac("sha256", Buffer.from(KEY, "base64"))
        .update(textToSign("blob", ACCOUNT, input({}), date))
        .digest("base64");
    expect(signer.sign(input({}))).toEqual({ authorization: `SharedKey ${ACCOUNT}:${mac(DATE)}`, "x-ms-date": DATE });
    now += 61_000;
    const later = "Fri, 26 Jun 2026 23:40:13 GMT";
    expect(signer.sign(input({}))).toEqual({ authorization: `SharedKey ${ACCOUNT}:${mac(later)}`, "x-ms-date": later });
  });

  test("of a SAS adds the date alone", () => {
    const signer = createSigner("blob", ACCOUNT, { method: "sas" }, { clock: () => at });
    expect(signer.sign(input({}))).toEqual({ "x-ms-date": DATE });
  });

  test("of a token sends the one that was taken for the request", () => {
    let token = "one";
    const signer = createSigner("table", ACCOUNT, { method: "bearer", token: () => token }, { clock: () => at });
    expect(signer.sign(input({}))).toEqual({ authorization: "Bearer one", "x-ms-date": DATE });
    token = "two";
    expect(signer.sign(input({})).authorization).toBe("Bearer two");
  });
});
