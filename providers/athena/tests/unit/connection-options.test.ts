/** What a connection is refused for before any socket, and what the host, the region and the TLS settings come to. */
import { describe, expect, test } from "bun:test";
import type { TlsSettings, TunnelFarEnd } from "@libredb/provider-sdk/calls";
import { readConnectionOptions } from "../../src/connection-options";
import { AthenaError } from "../../src/errors";
import { KEY_FIELDS, SECRET_ACCESS_KEY, SESSION_TOKEN } from "../helpers/credentials";

type Fields = Readonly<Record<string, string | number | boolean>>;

const VERIFIED: TlsSettings = { mode: "verify-system" };
const AWS = "athena.eu-west-1.amazonaws.com";

function read(connection: Fields, tls?: TlsSettings, tunnelFarEnd?: TunnelFarEnd) {
  return readConnectionOptions({ connection: { host: "localhost", ...KEY_FIELDS, ...connection }, tls, tunnelFarEnd });
}

function refusal(...args: Parameters<typeof read>): string {
  try {
    read(...args);
  } catch (error) {
    if (!(error instanceof AthenaError)) throw error;
    expect(error.kind).toBe("config");
    return error.message;
  }
  throw new Error("nothing was refused");
}

describe("the credentials", () => {
  test("a key ID and a secret are both required", () => {
    expect(refusal({ user: "" })).toContain("Access key ID");
    expect(refusal({ password: "" })).toContain("Secret access key");
  });

  test.each(["a b", "a,b", "a=b", "a/b", "a\nb", "é", "x".repeat(513)])("a key ID of another form: %j", (user) => {
    const said = refusal({ user });
    expect(said).toContain("Access key ID");
    expect(said).not.toContain(user);
  });

  test("one letter is a key ID", () => {
    expect(read({ user: "r" }).credentials.accessKeyId).toBe("r");
  });

  test.each(["with space", "line\n", "nul\0", "nb\u00a0sp"])(
    "a secret of another form is not repeated: %j",
    (password) => {
      const said = refusal({ password });
      expect(said).toContain("Secret access key");
      expect(said).not.toContain(password);
    },
  );

  test("a session token is optional, visible ASCII and at most what a header carries", () => {
    expect(read({}).credentials).toEqual({ accessKeyId: KEY_FIELDS.user, secretAccessKey: SECRET_ACCESS_KEY });
    expect(read({ sessionToken: "" }).credentials.sessionToken).toBeUndefined();
    expect(read({ sessionToken: SESSION_TOKEN }).credentials.sessionToken).toBe(SESSION_TOKEN);
    expect(read({ sessionToken: "t".repeat(8_192) }).credentials.sessionToken).toHaveLength(8_192);
    for (const sessionToken of ["t".repeat(8_193), "a b", "é"]) {
      const said = refusal({ sessionToken });
      expect(said).toContain("Session token");
      expect(said).not.toContain(sessionToken);
    }
  });

  test("the forms a server's text is searched for are those of the secret and of the token", () => {
    const { secretForms } = read({ sessionToken: SESSION_TOKEN });
    expect(secretForms).toContain(SECRET_ACCESS_KEY);
    expect(secretForms).toContain(SESSION_TOKEN);
    expect(secretForms).not.toContain(KEY_FIELDS.user);
  });
});

describe("an AWS host", () => {
  test.each([
    ["athena.eu-west-1.amazonaws.com", "eu-west-1"],
    ["Athena.EU-West-1.AmazonAWS.com", "eu-west-1"],
    ["athena.eu-west-1.amazonaws.com.", "eu-west-1"],
    ["athena-fips.us-east-1.amazonaws.com", "us-east-1"],
    ["athena.us-gov-west-1.amazonaws.com", "us-gov-west-1"],
    ["athena.eu-west-1.api.aws", "eu-west-1"],
    ["athena-fips.us-gov-west-1.api.aws", "us-gov-west-1"],
    ["athena.cn-north-1.amazonaws.com.cn", "cn-north-1"],
    ["athena.cn-north-1.api.amazonwebservices.com.cn", "cn-north-1"],
    ["athena.eusc-de-east-1.amazonaws.eu", "eusc-de-east-1"],
    ["athena.eusc-de-east-1.api.amazonwebservices.eu", "eusc-de-east-1"],
    ["athena.us-iso-east-1.c2s.ic.gov", "us-iso-east-1"],
    ["athena.us-iso-east-1.api.aws.ic.gov", "us-iso-east-1"],
    ["athena.us-isob-east-1.sc2s.sgov.gov", "us-isob-east-1"],
    ["athena.us-isob-east-1.api.aws.scloud", "us-isob-east-1"],
    ["athena.eu-isoe-west-1.cloud.adc-e.uk", "eu-isoe-west-1"],
    ["athena.eu-isoe-west-1.api.cloud-aws.adc-e.uk", "eu-isoe-west-1"],
    ["athena.us-isof-south-1.csp.hci.ic.gov", "us-isof-south-1"],
    ["athena.us-isof-south-1.api.aws.hci.ic.gov", "us-isof-south-1"],
    ["vpce-0a1b-2c3d.athena.us-east-1.vpce.amazonaws.com", "us-east-1"],
    ["vpce-0a1b-2c3d-us-east-1a.athena.us-east-1.vpce.amazonaws.com", "us-east-1"],
  ])("%s names its region", (host, region) => {
    expect(read({ host }, VERIFIED).region).toBe(region);
    expect(read({ host, region }, VERIFIED).region).toBe(region);
    expect(refusal({ host, allowInsecureAuth: true })).toStartWith("An AWS endpoint is reached over TLS");
  });

  test.each([
    "dynamodb.eu-west-1.amazonaws.com",
    "xathena.eu-west-1.amazonaws.com",
    "athena.amazonaws.com",
    "athena.eu-west-1.vpce.amazonaws.com",
    "my.athena.eu-west-1.amazonaws.com",
    "athena.eu-west-1.s3.amazonaws.com",
    "ec2-1-2-3-4.compute-1.amazonaws.com",
    "amazonaws.com",
    "ATHENA-streaming.eu-west-1.amazonaws.com.",
  ])("%s is one of AWS and none of Athena's, so nothing is sent to it", (host) => {
    const said =
      "This is an AWS address, but not one of Athena's. Enter athena.<region>.amazonaws.com, or the VPC endpoint of Athena. Nothing was sent.";
    expect(refusal({ host }, VERIFIED)).toBe(said);
    expect(refusal({ host: "127.0.0.1", port: 41_000 }, VERIFIED, { host, port: 443 })).toBe(said);
  });

  test.each([
    "athena.eu-west-1.amazonaws.com.example.org",
    "athena.us-east-1.amazonaws.example",
    "athena.us-east-1.xamazonaws.com",
    "athena.cn-north-1.api.amazonwebservices.com",
    "athena.us-iso-east-1.xc2s.ic.gov",
    "athena.us-iso-east-1.ic.gov",
  ])("%s is another host", (host) => {
    expect(read({ host, region: "eu-west-3" }, VERIFIED).region).toBe("eu-west-3");
    expect(refusal({ host })).toContain("without TLS");
  });

  test("a region that contradicts it is refused", () => {
    expect(refusal({ host: AWS, region: "us-east-1" }, VERIFIED)).toBe(
      "Host names the region eu-west-1, and Region says us-east-1. Clear Region or correct Host. Nothing was sent.",
    );
  });

  test.each<[string, TlsSettings | undefined]>([
    ["no TLS settings", undefined],
    ["TLS disabled", { mode: "disable" }],
    ["an unchecked certificate", { mode: "require" }],
    ["verification turned off", { mode: "verify-full", rejectUnauthorized: false }],
  ])("is refused with %s, whatever the user ticked", (_what, tls) => {
    const said = "An AWS endpoint is reached over TLS with its certificate checked.";
    expect(refusal({ host: AWS, allowInsecureAuth: true }, tls)).toStartWith(said);
    // Through a tunnel the rule reads where the tunnel ends.
    const tunnelled = { host: "127.0.0.1", port: 41_000, allowInsecureAuth: true };
    expect(refusal(tunnelled, tls, { host: `${AWS.toUpperCase()}.`, port: 443 })).toStartWith(said);
  });

  test("through a tunnel, the region and the certificate's name are the far end's", () => {
    const options = read({ host: "127.0.0.1", port: 41_000 }, VERIFIED, { host: AWS, port: 443 });
    expect(options).toMatchObject({
      region: "eu-west-1",
      origin: { scheme: "https", host: "127.0.0.1", port: 41_000 },
      tls: { rejectUnauthorized: true, identity: AWS },
    });
  });
});

describe("another host", () => {
  test("is signed for us-east-1 unless Region says otherwise", () => {
    expect(read({}).region).toBe("us-east-1");
    expect(read({ region: "" }).region).toBe("us-east-1");
    expect(read({ region: "eu-central-1" }).region).toBe("eu-central-1");
  });

  test.each(["EU-WEST-1", "a b", "a/b", "x".repeat(65)])("a region of another form: %j", (region) => {
    expect(refusal({ region })).toContain("Region");
  });

  test("answers in the clear only as this machine, through a tunnel or with consent", () => {
    const host = "athena.example";
    expect(refusal({ host })).toBe(
      "Query results would cross the network without TLS to a host that is not this machine. Choose an SSL mode under SSL / TLS, use an SSH tunnel, or tick Connect without TLS. Nothing was sent.",
    );
    expect(refusal({ host, sessionToken: SESSION_TOKEN }, { mode: "disable" })).toContain("without TLS");
    expect(read({ host, allowInsecureAuth: true }).origin.scheme).toBe("http");
    expect(read({ host: "127.0.0.1" }).tls).toBeNull();
    const tunnelled = read({ host: "127.0.0.1", port: 41_000 }, undefined, { host, port: 8_000 });
    expect(tunnelled).toMatchObject({ origin: { scheme: "http", port: 41_000 } });
  });

  test("the port is 443 unless stated, and a host that rewrites the address is refused", () => {
    expect(read({}).origin.port).toBe(443);
    expect(read({ port: 8_000 }).origin.port).toBe(8_000);
    expect(refusal({ host: "localhost/x" })).toContain("Invalid host");
    expect(refusal({ host: "" })).toContain("Invalid host");
  });
});

describe("the TLS settings", () => {
  const host = "athena.example";

  test("each mode states its verification, against the host's name without the root's dot", () => {
    expect(read({ host }, { mode: "disable" }, { host, port: 1 }).tls).toBeNull();
    expect(read({ host }, { mode: "require" }).tls?.rejectUnauthorized).toBe(false);
    for (const mode of ["verify-system", "verify-ca", "verify-full"] as const) {
      expect(read({ host: `${host}.` }, { mode }).tls).toEqual({ rejectUnauthorized: true, identity: host });
    }
    expect(read({ host: "[::1]" }, VERIFIED).tls?.identity).toBe("::1");
  });

  test("an authority and a client pair are handed on, and half a pair or another mode is refused", () => {
    const tls = read({ host }, { mode: "verify-ca", caCert: "CA", clientCert: "CERT", clientKey: "KEY" }).tls;
    expect(tls).toMatchObject({ ca: Buffer.from("CA"), cert: Buffer.from("CERT"), key: Buffer.from("KEY") });
    expect(refusal({ host }, { mode: "verify-ca", clientCert: "CERT", clientKey: "" })).toContain("both or neither");
    expect(refusal({ host }, { mode: "other" as never })).toContain("Invalid ssl.mode");
  });
});

describe("the statement's settings", () => {
  test("a workgroup left empty is primary", () => {
    expect(read({}).workgroup).toBe("primary");
    expect(read({ workgroup: "" }).workgroup).toBe("primary");
    expect(read({ workgroup: "team.a_1-x" }).workgroup).toBe("team.a_1-x");
    for (const workgroup of ["a b", "a/b", "é", "x".repeat(129)])
      expect(refusal({ workgroup })).toStartWith("Workgroup");
  });

  test("a result location is an address in S3", () => {
    expect(read({}).outputLocation).toBeUndefined();
    for (const outputLocation of ["s3://my-bucket", "s3://my-bucket/", "s3://a.b-1/x/y z/"]) {
      expect(read({ outputLocation }).outputLocation).toBe(outputLocation);
    }
    for (const outputLocation of ["my-bucket", "s3://", "s3://B/", "https://my-bucket/", "s3://b/", "s3://bkt/a\nb"]) {
      expect(refusal({ outputLocation })).toBe(
        "Query result location must be an S3 address such as s3://my-bucket/results/. Nothing was sent.",
      );
    }
  });

  test("a database is any name of 255 characters", () => {
    expect(read({}).database).toBeUndefined();
    expect(read({ database: "my db" }).database).toBe("my db");
    expect(read({ database: "x".repeat(255) }).database).toHaveLength(255);
    for (const database of ["x".repeat(256), "a\0b"]) expect(refusal({ database })).toStartWith("Database must be");
  });
});
