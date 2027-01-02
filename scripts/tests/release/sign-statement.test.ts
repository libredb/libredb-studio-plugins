/**
 * The child that signs the catalog's statement (scripts/release/sign-statement.mjs), with a stand-in for the `sigstore`
 * package, and with the real one where no workflow identity is there. A true signature needs the release workflow on
 * main, so none is made here.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { signStatement } from "../../release/statement";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const temporaries: string[] = [];
afterEach(() => {
  for (const directory of temporaries.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const SCRIPT = path.join(REPOSITORY_ROOT, "scripts/release/sign-statement.mjs");
const STATEMENT = '{"_type":"https://in-toto.io/Statement/v1","subject":[]}';
const WORKFLOW = "https://github.com/libredb/libredb-studio-plugins/.github/workflows/release.yml@refs/heads/main";

function temporary(): string {
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "sign-"));
  temporaries.push(directory);
  return directory;
}

/** The child, beside a stand-in `sigstore` whose `attest` signs `signed` (the payload itself when null). */
function standIn(verify: string, signed: string | null = null): { script: string; calls: string } {
  const directory = temporary();
  const script = path.join(directory, "sign-statement.mjs");
  const calls = path.join(directory, "calls.jsonl");
  copyFileSync(SCRIPT, script);
  const module = path.join(directory, "node_modules/sigstore");
  mkdirSync(module, { recursive: true });
  writeFileSync(path.join(module, "package.json"), '{"name":"sigstore","version":"1.0.0","main":"index.js"}');
  writeFileSync(
    path.join(module, "index.js"),
    `const { appendFileSync } = require("node:fs");
const log = (call) => appendFileSync(${JSON.stringify(calls)}, JSON.stringify(call) + "\\n");
exports.attest = async (payload, type, options) => {
  log({ attest: payload.toString("utf8"), type, options });
  const signed = ${JSON.stringify(signed)} ?? payload.toString("utf8");
  return { dsseEnvelope: { payloadType: type, payload: Buffer.from(signed).toString("base64") } };
};
exports.verify = async (bundle, options) => {
  log({ verify: bundle.dsseEnvelope.payloadType, options });
  ${verify}
};
`,
  );
  return { script, calls };
}

function run(script: string, input = STATEMENT): { status: number | null; stdout: string; stderr: string } {
  const env = { PATH: process.env.PATH ?? "", HOME: temporary() };
  return spawnSync("node", [script], { input, env, encoding: "utf8", timeout: 30_000 });
}

describe("the child that signs", () => {
  test("hands the statement over as in-toto, verifies the bundle as the release workflow's and prints it", () => {
    const { script, calls } = standIn("");
    const { status, stdout, stderr } = run(script);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      dsseEnvelope: {
        payloadType: "application/vnd.in-toto+json",
        payload: Buffer.from(STATEMENT).toString("base64"),
      },
    });
    const [attest, verify] = readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // The package's own limit for one request is five seconds.
    expect(attest).toMatchObject({
      attest: STATEMENT,
      type: "application/vnd.in-toto+json",
      options: { timeout: 60_000 },
    });
    expect(verify.options).toMatchObject({
      timeout: 60_000,
      certificateIssuer: "https://token.actions.githubusercontent.com",
      certificateOIDs: { "1.3.6.1.4.1.57264.1.12": "https://github.com/libredb/libredb-studio-plugins" },
    });
    // The package reads the identity as a pattern, so the whole of it is matched and no dot stands for any character.
    const identity = new RegExp(verify.options.certificateIdentityURI);
    expect(identity.test(WORKFLOW)).toBe(true);
    for (const other of [`${WORKFLOW}-2`, `x${WORKFLOW}`, WORKFLOW.replace("release.yml", "release-yml")]) {
      expect(identity.test(other)).toBe(false);
    }
  });

  test("prints no bundle that does not verify, and none over another statement", () => {
    const refused = run(standIn('throw new Error("certificate identity error");').script);
    expect(refused).toMatchObject({ status: 1, stdout: "" });
    expect(refused.stderr).toContain("certificate identity error");

    const other = run(standIn("", '{"subject":[]}').script);
    expect(other).toMatchObject({ status: 1, stdout: "" });
    expect(other.stderr).toContain("the bundle signs another statement than the one given");
  });

  test("without the workflow's identity the real package signs nothing, and the release names why", () => {
    const { status, stdout, stderr } = run(SCRIPT);
    expect({ status, stdout }).toEqual({ status: 1, stdout: "" });
    expect(stderr).toContain("IDENTITY_TOKEN_READ_ERROR");
    expect(() => signStatement(STATEMENT, { PATH: process.env.PATH, HOME: temporary() })).toThrow(
      /^the catalog could not be signed \(exit 1\): .*IDENTITY_TOKEN_READ_ERROR/,
    );
  });
});
