/** What a connection is refused for before any socket, and what its fields come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { type ClientCredentials, readConnectionOptions } from "../../src/connection-options";
import { IcebergError } from "../../src/errors";
import {
  ACCESS_KEY_ID,
  CLIENT_ID,
  CLIENT_SECRET,
  SECRET_ACCESS_KEY,
  TOKEN,
  WITH_AWS,
  WITH_OAUTH,
  WITH_TOKEN,
} from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const read = (connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) =>
  readConnectionOptions({ connection: { host: "localhost", ...connection }, tls, tunnelFarEnd });

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof IcebergError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

const host = "catalog.example";
const CHECKED: TlsSettings = { mode: "verify-system" };

test("a host alone is a catalog on 8181 that is asked without a sign-in", () => {
  expect(read({})).toEqual({
    origin: { scheme: "http", host: "localhost", port: 8181 },
    tls: null,
    base: "",
    warehouse: undefined,
    namespace: undefined,
    signIn: { kind: "none" },
    secretForms: [],
  });
});

describe("the path prefix", () => {
  test.each([
    ["", ""],
    ["/", ""],
    ["/api/catalog", "/api/catalog"],
    ["/api/catalog/", "/api/catalog"],
    ["/iceberg/dev%2fx", "/iceberg/dev%2Fx"],
    ["/v1/iceberg", "/v1/iceberg"],
    ["/av1", "/av1"],
  ])("%j is %j", (apiPath, base) => {
    expect(read({ apiPath }).base).toBe(base);
  });

  test.each(["api", "//api", "/a//b", "/a/../b", "/a/%2e%2E", "/.", "/a b", "/a?b", "/a#b", "/a%2", "/v1", "/a/v1/"])(
    "%j is refused",
    (apiPath) => {
      expect(refusal({ apiPath })).toBe(
        "Path prefix starts with / and takes a plain path such as /api/catalog, without /v1, which is added by itself. Nothing was sent.",
      );
    },
  );
});

test("a warehouse is any text without control characters", () => {
  expect(read({ warehouse: "arn:aws:s3tables:x" }).warehouse).toBe("arn:aws:s3tables:x");
  for (const warehouse of ["a\nb", "w".repeat(2_049)]) {
    expect(refusal({ warehouse })).toBe(
      "Warehouse must be at most 2,048 characters without control characters. Nothing was sent.",
    );
  }
});

test("a namespace is a name of the editor", () => {
  expect(read({ schema: 'shop."a.b"' }).namespace).toEqual(["shop", "a.b"]);
  expect(refusal({ schema: "a b" })).toStartWith("Write a name as namespace.table, with a dot between its parts.");
});

describe("no sign-in", () => {
  test("takes no user and no secret", () => {
    expect(refusal({ password: "x" })).toBe(
      "A token or a secret is given and no sign-in is chosen. Choose one under Sign-in, or clear it. Nothing was sent.",
    );
    expect(refusal({ user: "x" })).toStartWith("Client ID or access key ID belongs to another sign-in.");
  });

  test("another word than the four is refused", () => {
    expect(refusal({ authMethod: "constructor" })).toBe("Sign-in is none, token, oauth or sigv4. Nothing was sent.");
  });
});

describe("a token", () => {
  test("is kept, and its forms are what a server's text is searched for", () => {
    const { signIn, secretForms } = read(WITH_TOKEN);
    expect(signIn).toEqual({ kind: "token", token: TOKEN });
    expect(secretForms).toContain(TOKEN);
  });

  test("is required, and stands alone", () => {
    expect(refusal({ authMethod: "token" })).toBe("Token or secret is required. Nothing was sent.");
    expect(refusal({ ...WITH_TOKEN, user: "x" })).toStartWith("Client ID or access key ID belongs to another");
  });

  test.each(["a b", "a\nb", "\u015fifre", " a", "a".repeat(8_001)])("%j is none", (password) => {
    expect(refusal({ authMethod: "token", password })).toStartWith("Token or secret holds a blank or a character");
  });
});

describe("client credentials", () => {
  test("go to the catalog's own address, behind its path", () => {
    expect(read({ ...WITH_OAUTH, apiPath: "/api/catalog", oauthScope: "PRINCIPAL_ROLE:ALL" }).signIn).toEqual({
      kind: "oauth",
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      scope: "PRINCIPAL_ROLE:ALL",
      endpoint: { origin: { scheme: "http", host: "localhost", port: 8181 }, tls: null },
      path: "/api/catalog/v1/oauth/tokens",
      isElsewhere: false,
    });
  });

  test("need both of them, and a scope of plain words", () => {
    expect(refusal({ authMethod: "oauth", password: "x" })).toBe("Client ID is required. Nothing was sent.");
    expect(refusal({ ...WITH_OAUTH, user: "a b" })).toStartWith("Client ID must be 1 to 512 printable ASCII");
    for (const oauthScope of [" a", "a  b", "a\tb", "ä", "s".repeat(1_025)]) {
      expect(refusal({ ...WITH_OAUTH, oauthScope })).toStartWith("Scope is one or more words of plain characters");
    }
    expect(read({ ...WITH_OAUTH, oauthScope: "a b" }).signIn).toMatchObject({ scope: "a b" });
  });
});

describe("Token URL", () => {
  const at = (tokenUrl: string, more: Fields = {}, ...rest: [TlsSettings?, TunnelFarEnd?]) =>
    read({ ...WITH_OAUTH, tokenUrl, ...more }, ...rest).signIn as ClientCredentials;

  test("is another server with a certificate this machine's authorities know", () => {
    const pinned: TlsSettings = { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" };
    expect(at("https://Login.example.com/realms/lake/token", { host }, pinned)).toMatchObject({
      endpoint: {
        origin: { scheme: "https", host: "login.example.com", port: 443 },
        tls: { rejectUnauthorized: true, identity: "login.example.com" },
      },
      path: "/realms/lake/token",
      isElsewhere: true,
    });
    expect(Object.keys(at("https://login.example.com/t", { host }, pinned).endpoint.tls ?? {})).toEqual([
      "rejectUnauthorized",
      "identity",
    ]);
  });

  test("takes the connection's own TLS where it is the same server, and no other port of it", () => {
    const pinned: TlsSettings = { mode: "verify-ca", caCert: "CA" };
    const own = at("https://catalog.example:8181/token", { host }, pinned);
    expect(own.endpoint.tls?.ca).toEqual(Buffer.from("CA"));
    expect(at("https://catalog.example/token", { host }, pinned).endpoint.tls?.ca).toBeUndefined();
  });

  test.each([
    "login.example.com/token",
    "ftp://login.example.com/token",
    "https:///token",
    "https:login.example.com",
    "https://a:b@login.example.com/token",
    "https://a@login.example.com/token",
    "https://login.example.com/token?a=b",
    "https://login.example.com/token?",
    "https://login.example.com/token#a",
    "https://login.example.com//token",
    "https://login.example.com/a b",
    `https://login.example.com/${"a".repeat(2_048)}`,
  ])("%j is no address of one", (tokenUrl) => {
    expect(refusal({ ...WITH_OAUTH, tokenUrl })).toStartWith("Token URL is a whole address such as https://login.");
  });

  test("without TLS it is this machine, or asks for consent, which no address of AWS is given", () => {
    expect(at("http://127.0.0.1:8080/token").endpoint).toEqual({
      origin: { scheme: "http", host: "127.0.0.1", port: 8080 },
      tls: null,
    });
    expect(refusal({ ...WITH_OAUTH, tokenUrl: "http://login.example.com/token" })).toStartWith(
      "The client secret would cross the network without TLS to Token URL.",
    );
    const consent = { allowInsecureAuth: true };
    expect(at("http://login.example.com/token", consent).endpoint.origin.port).toBe(80);
    expect(
      refusal({ ...WITH_OAUTH, ...consent, tokenUrl: "http://cognito-idp.us-east-1.amazonaws.com/token" }),
    ).toContain("without TLS to Token URL");
  });

  test("does not go with a tunnel", () => {
    expect(refusal({ ...WITH_OAUTH, tokenUrl: "https://login.example.com/token" }, CHECKED, { host, port: 8181 })).toBe(
      "An SSH tunnel carries one address, and Token URL is a second one. Clear it, or turn the tunnel off. Nothing was sent.",
    );
  });
});

describe("an AWS key", () => {
  const signedFor = (fields: Fields, tls?: TlsSettings) => {
    const { signIn } = read({ ...WITH_AWS, ...fields }, tls);
    return signIn.kind === "sigv4" ? signIn.signedFor : undefined;
  };

  test("signs, and the forms of its secret are searched for", () => {
    const { signIn, secretForms } = read({ ...WITH_AWS, sessionToken: "session/one=" });
    expect(signIn).toEqual({
      kind: "sigv4",
      keys: { accessKeyId: ACCESS_KEY_ID, secretAccessKey: SECRET_ACCESS_KEY, sessionToken: "session/one=" },
      signedFor: { service: "s3tables", region: "us-east-1" },
    });
    expect(secretForms).toContain(SECRET_ACCESS_KEY);
    expect(secretForms).toContain("session/one=");
  });

  test.each([
    ["glue.eu-west-1.amazonaws.com", "glue", "eu-west-1"],
    ["s3tables.us-gov-west-1.amazonaws.com", "s3tables", "us-gov-west-1"],
    ["glue.cn-north-1.amazonaws.com.cn", "glue", "cn-north-1"],
    ["glue-fips.us-east-2.api.aws", "glue", "us-east-2"],
    ["vpce-1.glue.us-west-2.vpce.amazonaws.com", "glue", "us-west-2"],
  ])("%s is signed for %s in %s", (awsHost, service, region) => {
    expect(signedFor({ host: awsHost }, CHECKED)).toEqual({ service, region });
  });

  test("the region of another server is the field's", () => {
    expect(signedFor({ region: "eu-central-1" })).toEqual({ service: "s3tables", region: "eu-central-1" });
    expect(signedFor({ host: "glue.example", region: "a" })).toEqual({ service: "s3tables", region: "a" });
  });

  test("a region that is none, or not that of the host, is refused", () => {
    expect(refusal({ ...WITH_AWS, region: "EU" })).toStartWith("Region must be 1 to 64 lower-case letters");
    expect(refusal({ ...WITH_AWS, host: "glue.eu-west-1.amazonaws.com", region: "us-east-1" }, CHECKED)).toBe(
      "Host names the region eu-west-1, and Region says us-east-1. Clear Region or correct Host. Nothing was sent.",
    );
  });

  test("the key ID ends no field of the header it stands in", () => {
    for (const user of ["A,B", "A=B", "A/B", "A B"]) {
      expect(refusal({ ...WITH_AWS, user })).toStartWith("Access key ID must be 1 to 512 printable ASCII");
    }
    expect(refusal({ ...WITH_AWS, user: "" })).toBe("Access key ID is required. Nothing was sent.");
    expect(refusal({ ...WITH_AWS, sessionToken: "a b" })).toStartWith("Session token must be at most 8,192");
  });
});

describe("an address of AWS", () => {
  test.each([
    "glue.eu-west-1.amazonaws.com",
    "GLUE.EU-WEST-1.AMAZONAWS.COM",
    "lb.eu-west-1.elb.amazonaws.com",
    "glue.a.api.aws",
  ])("%s is reached with a checked certificate alone", (awsHost) => {
    for (const tls of [undefined, { mode: "disable" }, { mode: "require" }] as const) {
      expect(refusal({ host: awsHost, allowInsecureAuth: true }, tls)).toBe(
        "An AWS endpoint is reached over TLS with its certificate checked. Choose SSL mode verify-system. Nothing was sent.",
      );
    }
    expect(read({ host: awsHost }, CHECKED).origin.scheme).toBe("https");
  });

  test("is told from a host that only looks like one", () => {
    expect(read({ host: "amazonaws.com.example" }).origin.scheme).toBe("http");
    expect(read({ host: "notamazonaws.com" }).origin.scheme).toBe("http");
  });

  test("keeps that rule behind a tunnel", () => {
    const farEnd = { host: "glue.eu-west-1.amazonaws.com", port: 443 };
    expect(refusal({ host: "127.0.0.1", port: 41_000 }, undefined, farEnd)).toStartWith("An AWS endpoint is reached");
  });
});

describe("a secret without TLS", () => {
  test.each([WITH_TOKEN, WITH_OAUTH, { ...WITH_AWS, sessionToken: "a" }])(
    "goes to this machine, through a tunnel or with consent alone",
    (signIn) => {
      expect(refusal({ host, ...signIn })).toStartWith("The token or the secret would cross the network without TLS");
      expect(read({ host: "127.0.0.1", ...signIn }).tls).toBeNull();
      expect(read({ host, ...signIn, allowInsecureAuth: true }).origin.scheme).toBe("http");
      expect(read({ host: "127.0.0.1", port: 41_000, ...signIn }, undefined, { host, port: 8181 }).tls).toBeNull();
      expect(read({ host, ...signIn }, { mode: "require" }).origin.scheme).toBe("https");
    },
  );

  test("is no question where none is sent", () => {
    expect(read({ host }).tls).toBeNull();
    expect(read({ host, ...WITH_AWS }).tls).toBeNull();
  });
});

describe("the TLS settings", () => {
  test("each mode states its verification, against the far end's name without the root's dot", () => {
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, { mode: "verify-full" }, { host, port: 8181 });
    expect(tunnelled).toMatchObject({ origin: { host: "127.0.0.1", port: 41_000 }, tls: { identity: host } });
    expect(read({ host: "[::1]" }, { mode: "verify-full" }).tls?.identity).toBe("::1");
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const { tls } = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" });
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});

test("a host that rewrites the address is refused", () => {
  expect(refusal({ host: "localhost/x" })).toContain("Invalid host");
  expect(refusal({ host: "" })).toContain("Invalid host");
});
