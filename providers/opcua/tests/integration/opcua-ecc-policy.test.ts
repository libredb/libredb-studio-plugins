/**
 * The elliptic-curve security policies, which a connection dials when its `securityPolicyUri` names one. The client
 * library holds them in a package of its own, `node-opcua-security-ecc`, and refuses to speak one while nothing has
 * imported it, so this file drives them through the package's own bridge against a real server in this process.
 *
 * THIS FILE NEVER IMPORTS THAT PACKAGE. Its registry is one per process, so an import here would define the policies
 * for the bridge too and hide a bridge that does not. The server below speaks them because `src/library.ts` does.
 *
 * ECC_nistP256_ChaChaPoly is not driven here: Bun 1.5.0 has no ChaCha20-Poly1305 cipher ("Unknown cipher").
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// The guard before the library, as the driver chunk's entry (wire.ts) installs it.
import "../../src/hostname-guard";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";
import { MessageSecurityMode, SecurityPolicy } from "node-opcua-client";
import { OPCUAServer } from "node-opcua-server";
import type { OpcuaSessionOptions } from "../../src/connection-options";
import { OpcuaConfigError } from "../../src/errors";
import { openLibrarySession } from "../../src/library";
import { passThroughEgress } from "../helpers/egress";

const PATH_SEGMENT = "/libredb-ecc";
const POLICIES = [SecurityPolicy.ECC_nistP256, SecurityPolicy.ECC_nistP256_AesGcm];

let scratch = "";
let server: OPCUAServer | undefined;
let port = 0;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "opcua-ecc-"));
  server = new OPCUAServer({
    port: 0,
    resourcePath: PATH_SEGMENT,
    serverCertificateManager: new OPCUACertificateManager({
      rootFolder: join(scratch, "server-pki"),
      automaticallyAcceptUnknownCertificate: true,
    }),
    // Named, or the library makes its default store, with a private key, in the home of whoever runs the suite.
    userCertificateManager: new OPCUACertificateManager({ rootFolder: join(scratch, "user-pki") }),
    securityPolicies: POLICIES,
    securityModes: [MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt],
  });
  await server.initialize();
  await server.start();
  port = server.endpoints[0]?.port ?? 0;
}, 60_000);

afterAll(async () => {
  await server?.shutdown(0);
  rmSync(scratch, { recursive: true, force: true });
});

describe("a connection that names an elliptic-curve policy", () => {
  test.each(POLICIES.flatMap((policyUri) => (["Sign", "SignAndEncrypt"] as const).map((mode) => [mode, policyUri])))(
    "opens a session and reads on %s %s once the server's certificate is trusted",
    async (mode, policyUri) => {
      const pkiRoot = mkdtempSync(join(scratch, "client-pki-"));
      const options: OpcuaSessionOptions = {
        endpointUrl: `opc.tcp://127.0.0.1:${port}${PATH_SEGMENT}`,
        host: "127.0.0.1",
        port,
        mode: mode as OpcuaSessionOptions["mode"],
        policyUri,
        identity: "anonymous",
        pkiRoot,
        tunnelled: false,
        egress: passThroughEgress(),
      };
      await expect(openLibrarySession(options)).rejects.toThrow(OpcuaConfigError);
      for (const refused of readdirSync(join(pkiRoot, "rejected"))) {
        renameSync(join(pkiRoot, "rejected", refused), join(pkiRoot, "trusted", "certs", refused));
      }
      const session = await openLibrarySession(options);
      try {
        const [state] = await session.read(["i=2259"]);
        expect(state?.statusCode).toBe("Good");
      } finally {
        await session.close();
      }
    },
    60_000,
  );
});
