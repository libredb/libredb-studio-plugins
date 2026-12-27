/**
 * The two certificate stores of an in-process test server, each in a folder of its own under `directory`, which the
 * caller removes: one for the clients' certificates, one for the users'.
 *
 * BOTH ARE NAMED. A server handed no store for its users makes the library's default one, with a private key, in the
 * home of whoever runs the suite. Both accept every certificate: the client's trust is what this package makes strict.
 */
// The guard before the library, as the driver chunk's entry (wire.ts) installs it.
import "../../src/hostname-guard";
import { join } from "node:path";
import { OPCUACertificateManager } from "node-opcua-certificate-manager";

export function serverStores(directory: string): {
  readonly serverCertificateManager: OPCUACertificateManager;
  readonly userCertificateManager: OPCUACertificateManager;
} {
  const store = (name: string) =>
    new OPCUACertificateManager({ rootFolder: join(directory, name), automaticallyAcceptUnknownCertificate: true });
  return { serverCertificateManager: store("server-pki"), userCertificateManager: store("user-pki") };
}
