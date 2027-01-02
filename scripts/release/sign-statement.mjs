/**
 * Signs one in-toto statement with the release workflow's own identity, through the public Sigstore, which npm's
 * provenance goes through too. statement.ts runs it in a process of its own, which is handed the two variables that mint
 * the workflow's identity token. `npm publish` is handed them too, and no other child process of the release is. Code
 * that runs in the release job is trusted all the same: it could read them from the release's own process, or change a
 * file the release runs.
 *
 * Run: node scripts/release/sign-statement.mjs
 * The statement on standard input gives its Sigstore bundle, as JSON, on standard output. The bundle is verified first
 * as a reader verifies it, so one that no reader would take never leaves this process. That check reads Sigstore's trust
 * root from `tuf-repo-cdn.sigstore.dev`, which `npm publish --provenance` does not ask; where that host does not answer,
 * this process fails and the release ends before anything is published.
 */
import { readFileSync } from "node:fs";
import { attest, verify } from "sigstore";

/** How long one request to Sigstore may take; the package's own five seconds are short for a busy service. */
const TIMEOUT_MS = 60_000;
const PAYLOAD_TYPE = "application/vnd.in-toto+json";
const REPOSITORY = "https://github.com/libredb/libredb-studio-plugins";
const WORKFLOW = `${REPOSITORY}/.github/workflows/release.yml@refs/heads/main`;
/** The certificate's extension that names the repository whose source the workflow ran on. */
const SOURCE_REPOSITORY_OID = "1.3.6.1.4.1.57264.1.12";

try {
  const statement = readFileSync(0);
  const bundle = await attest(statement, PAYLOAD_TYPE, { timeout: TIMEOUT_MS });
  await verify(bundle, {
    timeout: TIMEOUT_MS,
    certificateIssuer: "https://token.actions.githubusercontent.com",
    // The package reads this as a pattern and looks for it anywhere in the identity.
    certificateIdentityURI: `^${WORKFLOW.replaceAll(".", "\\.")}$`,
    certificateOIDs: { [SOURCE_REPOSITORY_OID]: REPOSITORY },
  });
  const { payload, payloadType } = bundle.dsseEnvelope;
  if (payloadType !== PAYLOAD_TYPE || !Buffer.from(payload, "base64").equals(statement)) {
    throw new Error("the bundle signs another statement than the one given");
  }
  process.stdout.write(JSON.stringify(bundle));
} catch (error) {
  // A bundle goes out whole or not at all, and the reason in one line, for the release's refusal.
  const { code, message, cause } = error;
  process.stderr.write([code, message, cause?.message].filter((part) => part !== undefined).join(": "));
  process.exitCode = 1;
}
