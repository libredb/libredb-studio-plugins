#!/usr/bin/env bun
/**
 * The Node release of libredb-studio's image: the `<major>.<minor>.<patch>` of the one
 * `FROM node:<major>.<minor>.<patch>-<variant> AS runner` line of its Dockerfile, which its Dockerfile.alpine's runner
 * stage must name too, since the two images ship one Node release. The image-node workflow
 * (.github/workflows/image-node.yml) reads Studio's two files with it and installs that release for the runtime cases.
 * Ported from the shell of libredb-studio's ci.yml step "Read the Node release of the Dockerfile runner stages".
 *
 * Run: bun scripts/image-node-release.ts <Dockerfile> <Dockerfile.alpine>
 * It prints the release and exits 0, or prints why to the error stream and exits 1; any other command line exits 2.
 */
import { readFileSync } from "node:fs";

const RUNNER = /^FROM node:([^-\s]*)-\S* AS runner$/gm;
const RELEASE = /^\d+\.\d+\.\d+$/;

/** The release a Dockerfile's runner stage names, or the reason it names none or several. */
export function runnerNodeRelease(text: string): { release: string } | { problem: string } {
  const found = [...text.matchAll(RUNNER)].map((match) => match[1] as string);
  if (found.length !== 1 || !RELEASE.test(found[0] as string)) {
    return {
      problem: `the runner stage must be one FROM node:<major>.<minor>.<patch>-<variant> AS runner line; read '${found.join(" ")}'`,
    };
  }
  return { release: found[0] as string };
}

/** The image's release, read from the two Dockerfiles' texts, or the reason there is none. */
export function imageNodeRelease(debian: string, alpine: string): { release: string } | { problem: string } {
  const first = runnerNodeRelease(debian);
  if ("problem" in first) return { problem: `Dockerfile: ${first.problem}` };
  const second = runnerNodeRelease(alpine);
  const named = "release" in second ? second.release : second.problem;
  if (!("release" in second) || second.release !== first.release) {
    return {
      problem: `Dockerfile.alpine: its runner stage names '${named}' and Dockerfile's names ${first.release}; the two images must ship one Node release`,
    };
  }
  return first;
}

if (import.meta.main) {
  const files = process.argv.slice(2);
  if (files.length !== 2) {
    console.error("Usage: bun scripts/image-node-release.ts <Dockerfile> <Dockerfile.alpine>");
    process.exit(2);
  }
  const [debian, alpine] = files.map((file) => readFileSync(file, "utf8")) as [string, string];
  const read = imageNodeRelease(debian, alpine);
  if ("problem" in read) {
    console.error(read.problem);
    process.exit(1);
  }
  console.log(read.release);
}
