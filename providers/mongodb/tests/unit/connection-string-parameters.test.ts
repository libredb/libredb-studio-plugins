/**
 * What a MongoDB connection string may state, held through the provider record's open.
 *
 * TLS material is set in the connection's SSL / TLS settings, as PEM text. A connection string that names a file with
 * `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile`, in any letter case as the driver reads them, is refused by the
 * parameter as written before any client is made.
 *
 * The driver is the stand-in of tests/helpers/driver.ts, handed as the record's driver seam: the URI it records is
 * the client made, so an empty one is no client. The address built from typed fields is read back with the real driver's
 * own parser, whose client opens nothing until it is asked to connect. A database name that holds a
 * `?` is refused before any client is made.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { defineProvider, envReader, type ProviderImpl } from "@libredb/provider-sdk/calls";
import { type ServedHandle, serve } from "@libredb/provider-sdk/testing";
import { MongoClient } from "mongodb";
import manifest from "../../libredb-provider.json" with { type: "json" };
import {
  ambientSignInRefused,
  certificateFileParameterRefused,
  environmentPropertyRefused,
  nameCheckRelaxedBesideMode,
  OPTIONS_IN_DATABASE_NAME,
} from "../../src/connection-string-parameters";
import { MONGODB_FUNCTIONS } from "../../src/functions";
import { mongodbProviderImpl } from "../../src/provider";
import { mongoDriver, resetMongoDriver, standInDriver } from "../helpers/driver";
import { EDITOR, openContext, refusalOf, rejection } from "../helpers/served";

let deadline = 0;

function call() {
  return { deadline, signal: new AbortController().signal, env: envReader([], () => undefined) };
}

function served(): ProviderImpl<ServedHandle> {
  return serve(defineProvider(manifest, mongodbProviderImpl({ driver: standInDriver }), MONGODB_FUNCTIONS));
}

beforeEach(() => {
  deadline = Date.now() + 60_000;
  resetMongoDriver();
});

/** The refusal of an open of `connectionString`, with `tls` as the connection's SSL / TLS settings where given. */
async function openRefusal(connectionString: string, tls?: { mode: "verify-full"; caCert: string }) {
  const context = { ...openContext({ connectionString }, EDITOR, call()), ...(tls === undefined ? {} : { tls }) };
  return refusalOf(await rejection(served().open(context)));
}

describe("a file named in the connection string", () => {
  for (const parameter of ["tlsCAFile", "tlsCertificateKeyFile", "tlsCRLFile"]) {
    test(`${parameter} is refused by name before any client is made`, async () => {
      const refusal = await openRefusal(`mongodb://db.example.test:27017/app?tls=true&${parameter}=/x/file.pem`);

      expect(refusal).toEqual({ kind: "config", message: certificateFileParameterRefused(parameter) });
      expect(mongoDriver.lastUri).toBe("");
    });
  }

  test("the parameter is matched in any letter case and named as written", async () => {
    const refusal = await openRefusal("mongodb+srv://cluster.example.test/app?TLSCAFILE=/x/ca.pem");

    expect(refusal.message).toBe(certificateFileParameterRefused("TLSCAFILE"));
    expect(mongoDriver.lastUri).toBe("");
  });

  test("it is refused beside a CA in the connection's SSL / TLS settings too", async () => {
    const refusal = await openRefusal("mongodb://db.example.test/app?tlsCAFile=/x/ca.pem", {
      mode: "verify-full",
      caCert: "PEM",
    });

    expect(refusal.message).toBe(certificateFileParameterRefused("tlsCAFile"));
    expect(certificateFileParameterRefused("tlsCAFile")).toBe(
      "The connection string names a file with tlsCAFile, which Studio does not open. Remove tlsCAFile from the " +
        "connection string and paste the certificate or key into the connection's SSL / TLS settings instead.",
    );
  });

  test("a revocation list file is refused in words of its own, since the settings hold no revocation list", () => {
    expect(certificateFileParameterRefused("tlsCRLFile")).toBe(
      "The connection string names a file with tlsCRLFile, which Studio does not open, and a connection's SSL / TLS " +
        "settings hold no certificate revocation list. Remove tlsCRLFile from the connection string.",
    );
  });

  test("a string without a TLS file parameter opens", async () => {
    const answer = await served().open(
      openContext({ connectionString: "mongodb://db.example.test:27017/app?tls=true" }, EDITOR, call()),
    );

    expect(answer.handle).toBeDefined();
    expect(mongoDriver.lastUri).toBe("mongodb://db.example.test:27017/app?tls=true");
  });
});

describe("a sign-in with credentials the connection does not state", () => {
  for (const [query, mechanism] of [
    ["authMechanism=MONGODB-AWS", "MONGODB-AWS"],
    ["authMechanism=mongodb-aws", "mongodb-aws"],
    ["authMechanism=GSSAPI", "GSSAPI"],
  ] as const) {
    test(`${query} is refused by its mechanism before any client is made`, async () => {
      const refusal = await openRefusal(`mongodb://db.example.test:27017/app?${query}`);

      expect(refusal).toEqual({ kind: "config", message: ambientSignInRefused(mechanism) });
      expect(mongoDriver.lastUri).toBe("");
    });
  }

  for (const environment of ["k8s", "azure", "gcp", "test", "a-later-one"]) {
    test(`MONGODB-OIDC with ENVIRONMENT:${environment} is refused by the property before any client is made`, async () => {
      const refusal = await openRefusal(
        "mongodb://db.example.test:27017/app?authMechanism=MONGODB-OIDC&authMechanismProperties=" +
          encodeURIComponent(`TOKEN_RESOURCE:api://x,ENVIRONMENT:${environment}`),
      );

      expect(refusal).toEqual({ kind: "config", message: environmentPropertyRefused("ENVIRONMENT") });
      expect(mongoDriver.lastUri).toBe("");
    });
  }

  test("the property is matched in any letter case and named as written", async () => {
    const refusal = await openRefusal(
      "mongodb://db.example.test/app?authMechanism=MONGODB-OIDC&authMechanismProperties=environment:k8s",
    );

    expect(refusal.message).toBe(environmentPropertyRefused("environment"));
  });

  test("the refusals say how to sign in instead", () => {
    expect(ambientSignInRefused("MONGODB-AWS")).toBe(
      "Studio signs in to MongoDB only with the credentials the connection states, so authMechanism=MONGODB-AWS is " +
        "not accepted. Remove it and sign in with the connection's user and password, or with a client certificate " +
        "under SSL / TLS and authMechanism=MONGODB-X509.",
    );
    expect(environmentPropertyRefused("ENVIRONMENT")).toBe(
      "Studio signs in to MongoDB only with the credentials the connection states, so the ENVIRONMENT " +
        "authentication property is not accepted. Remove it from authMechanismProperties and sign in with the " +
        "connection's user and password, or with a client certificate under SSL / TLS and authMechanism=MONGODB-X509.",
    );
  });

  test("a sign-in the connection states opens", async () => {
    const answer = await served().open(
      openContext(
        { connectionString: "mongodb://app:pw@db.example.test/app?authMechanism=SCRAM-SHA-256&authSource=admin" },
        EDITOR,
        call(),
      ),
    );

    expect(answer.handle).toBeDefined();
  });
});

describe("a connection string that relaxes the server name check", () => {
  for (const query of ["tlsAllowInvalidHostnames=true", "tlsInsecure=true", "TLSINSECURE=TRUE"]) {
    for (const mode of ["verify-system", "verify-full"] as const) {
      test(`${query} is refused beside ${mode}, which checks the name, before any client is made`, async () => {
        const context = {
          ...openContext({ connectionString: `mongodb://db.example.test/app?${query}` }, EDITOR, call()),
          tls: { mode },
        };

        const refusal = refusalOf(await rejection(served().open(context)));

        expect(refusal).toEqual({
          kind: "config",
          message: nameCheckRelaxedBesideMode(query.slice(0, query.indexOf("=")), mode),
        });
        expect(mongoDriver.lastUri).toBe("");
      });
    }
  }

  test("the refusal names the conflict", () => {
    expect(nameCheckRelaxedBesideMode("tlsInsecure", "verify-full")).toBe(
      "The connection string turns off the check of the server's name with tlsInsecure, and the connection's SSL / " +
        'TLS settings choose "verify-full", which checks it. Remove tlsInsecure from the connection string, or ' +
        "choose verify-ca or require under SSL / TLS.",
    );
  });

  for (const [query, mode] of [
    ["tlsAllowInvalidHostnames=true", "verify-ca"],
    ["tlsInsecure=true", "require"],
    ["tlsAllowInvalidHostnames=false", "verify-full"],
  ] as const) {
    test(`${query} beside ${mode} opens`, async () => {
      const context = {
        ...openContext({ connectionString: `mongodb://db.example.test/app?${query}` }, EDITOR, call()),
        tls: { mode },
      };

      const answer = await served().open(context);

      expect(answer.handle).toBeDefined();
    });
  }

  test("where the settings choose no mode, the string's TLS decides", async () => {
    const answer = await served().open(
      openContext({ connectionString: "mongodb://db.example.test/app?tls=true&tlsInsecure=true" }, EDITOR, call()),
    );

    expect(answer.handle).toBeDefined();
  });
});

/** What the real driver reads from the address the package builds for a connection whose Database field is `database`. */
async function readByDriver(database: string) {
  await served().open(
    openContext({ host: "db.example.test", port: 27017, user: "app", password: "pw", database }, EDITOR, call()),
  );
  return new MongoClient(mongoDriver.lastUri).options;
}

describe("a database name typed in its field", () => {
  for (const name of ["shop", "100%", "a/b", "a#b", "a&b", "ürün"]) {
    test(`${name} is the database the driver opens and signs in to`, async () => {
      const options = await readByDriver(name);

      expect(options.dbName).toBe(name);
      expect(options.credentials?.source).toBe(name);
    });
  }

  test("a plain name, and an empty one, are written as typed", async () => {
    await readByDriver("shop");
    expect(mongoDriver.lastUri).toBe("mongodb://app:pw@db.example.test:27017/shop");

    await readByDriver("");
    expect(mongoDriver.lastUri).toBe("mongodb://app:pw@db.example.test:27017/");
  });

  for (const name of [
    "a?b=c",
    "shop?",
    "shop?tls=true",
    "shop?authSource=admin",
    "shop?tlsCAFile=/x/ca.pem",
    "shop?authMechanism=MONGODB-AWS",
    "shop?authMechanismProperties=ENVIRONMENT:k8s",
    "shop?tlsAllowInvalidHostnames=true",
    "shop?replicaSet=rs1",
  ]) {
    test(`${name} is refused before any client is made`, async () => {
      const refusal = refusalOf(
        await rejection(served().open(openContext({ host: "db.example.test", database: name }, EDITOR, call()))),
      );

      expect(refusal).toEqual({ kind: "config", message: OPTIONS_IN_DATABASE_NAME });
      expect(mongoDriver.lastUri).toBe("");
    });
  }

  test("the refusal says where the options go", () => {
    expect(OPTIONS_IN_DATABASE_NAME).toBe(
      'Database Name holds "?", and a database name takes no options. Write only the name there, and the options in ' +
        "the connection string.",
    );
  });

  test("beside a connection string, which is dialled as written, the name is not refused", async () => {
    const connectionString = "mongodb://db.example.test:27017/app?tls=true";

    const answer = await served().open(openContext({ connectionString, database: "shop?tls=true" }, EDITOR, call()));

    expect(answer.handle).toBeDefined();
    expect(mongoDriver.lastUri).toBe(connectionString);
  });
});
