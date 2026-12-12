#!/usr/bin/env node
// Enforce the line coverage floor on the merged lcov report, per workspace package.
//
// Ported from libredb-studio's scripts/check-coverage.mjs, per-package areas only. An
// area is one workspace package: the records under sdk/src/ or providers/<name>/src/.
// AREA_FLOOR_PERCENT of each area's DA lines must have hits. A package is measured on
// its own so a small one cannot hide its gaps in a total. Under the floor this guard
// fails, naming each package below it and printing its uncovered file:line ranges; at
// or above it prints one line naming the lowest package. The gate reads the full
// merged report: a partial run's merge covers too little to pass. Measurement quirks
// (phantom lines from load-only processes, non-executable lines) are handled upstream
// by scripts/merge-lcov.mjs.
//
// The merge keeps only records under a package's src/, so a record outside one means
// the script was given a raw or foreign report: it is refused by name, never counted.
// Every workspace package with a src/ directory must contribute at least one record: a
// package no test loads has no record at all, so it could never show a gap.

import fs from "node:fs";
import path from "node:path";
import { isPackageSourcePath, packageDirectoryOf, workspacePackageDirectories } from "./workspace-packages.mjs";

/** The share of each package's DA records that must have hits, in whole percent. */
const AREA_FLOOR_PERCENT = 90;

/** The area of a record's path: its package directory, `sdk` or `providers/<name>`, or null outside a package's src/. */
function areaOf(file) {
  return isPackageSourcePath(file) ? packageDirectoryOf(file) : null;
}

function compressRanges(lines) {
  if (lines.length === 0) return "";
  const out = [];
  let start = lines[0];
  let end = lines[0];
  for (const n of lines.slice(1)) {
    if (n === end + 1) {
      end = n;
      continue;
    }
    out.push(start === end ? `${start}` : `${start}-${end}`);
    start = n;
    end = n;
  }
  out.push(start === end ? `${start}` : `${start}-${end}`);
  return out.join(",");
}

/** The workspace packages under `root` that have a src/ directory and no record in `files`. */
function packagesWithoutRecords(root, files) {
  return workspacePackageDirectories(root).filter(
    (directory) =>
      fs.existsSync(path.join(root, directory, "src")) && !files.some((file) => file.startsWith(`${directory}/src/`)),
  );
}

/** `covered/total lines (percent%)`, truncated, never rounded, so a share just under a floor never prints as it. */
function share({ covered, total }) {
  return `${covered}/${total} lines (${(Math.floor((10000 * covered) / total) / 100).toFixed(2)}%)`;
}

/** Whether `count` holds `floorPercent`, compared in integers. */
function holds(count, floorPercent) {
  return count.covered * 100 >= floorPercent * count.total;
}

/** Prints the uncovered ranges of `gaps`, the file with the most uncovered lines first. */
function printGaps(subject, gaps) {
  console.error(`Uncovered lines of ${subject}:`);
  for (const [file, lines] of [...gaps.entries()].sort((a, b) => b[1].length - a[1].length)) {
    lines.sort((a, b) => a - b);
    console.error(`  ${file}: ${lines.length} line(s) [${compressRanges(lines)}]`);
  }
}

function main() {
  const reportPath = process.argv[2] || "coverage/lcov.info";
  const root = path.resolve(import.meta.dirname, "..");

  let content;
  try {
    content = fs.readFileSync(reportPath, "utf8");
  } catch {
    console.error(`check-coverage: cannot read ${reportPath}: run \`bun run test:coverage\` first`);
    process.exit(1);
  }

  let total = 0;
  const areas = new Map();
  const gaps = new Map();
  const files = [];
  const outside = [];
  let currentFile = "";
  let currentArea = null;

  for (const line of content.split("\n")) {
    if (line.startsWith("SF:")) {
      // A path written on Windows (c8 writes SF:src\x.ts there) is read with forward
      // slashes, as scripts/merge-lcov.mjs reads it, so it lands in its area.
      currentFile = line.slice(3).trim().replaceAll("\\", "/");
      currentArea = areaOf(currentFile);
      files.push(currentFile);
      if (currentArea === null) outside.push(currentFile);
    } else if (line.startsWith("DA:")) {
      // Gate contract: fail loudly on malformed input instead of producing
      // confusing output (empty filenames, NaN line numbers). The optional
      // third lcov field (checksum) is tolerated and ignored.
      if (!currentFile) {
        console.error(`check-coverage: malformed lcov: DA record before any SF record: "${line}"`);
        process.exit(1);
      }
      const [lineNoRaw, hitsRaw] = line.slice(3).split(",");
      const lineNo = Number(lineNoRaw);
      const hits = Number(hitsRaw);
      if (!Number.isFinite(lineNo) || !Number.isFinite(hits)) {
        console.error(`check-coverage: malformed lcov: non-numeric DA record: "${line}"`);
        process.exit(1);
      }
      if (currentArea === null) continue;
      const area = areas.get(currentArea) || { covered: 0, total: 0 };
      areas.set(currentArea, area);
      total += 1;
      area.total += 1;
      if (hits > 0) {
        area.covered += 1;
      } else {
        const fileGaps = gaps.get(currentFile) || [];
        fileGaps.push(lineNo);
        gaps.set(currentFile, fileGaps);
      }
    }
  }

  if (outside.length > 0) {
    const named = [...new Set(outside)].sort();
    console.error(
      `check-coverage: FAIL, ${named.length} record(s) in ${reportPath} are under no package's src/, so no area holds them:`,
    );
    for (const file of named) console.error(`  ${file}`);
    console.error(
      "The gate reads the report scripts/merge-lcov.mjs writes, which keeps only those paths; a raw or foreign report is not one.",
    );
    process.exit(1);
  }

  const missing = packagesWithoutRecords(root, files);
  if (missing.length > 0) {
    console.error(
      `check-coverage: FAIL, ${missing.length} workspace package(s) have source and no record in ${reportPath}:`,
    );
    for (const directory of missing) {
      console.error(`  ${directory}: no coverage record under ${directory}/src/, so no test loads its source`);
    }
    process.exit(1);
  }

  if (total === 0) {
    console.error(`check-coverage: ${reportPath} contains no DA records`);
    process.exit(1);
  }

  let failed = false;
  const byName = [...areas.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const under = byName.filter(([, count]) => !holds(count, AREA_FLOOR_PERCENT));
  if (under.length === 0) {
    // The lowest share, compared without division (a/b < c/d is a*d < c*b for positive
    // totals); on a tie the first in name order stays.
    const [lowestName, lowest] = byName.reduce((low, next) =>
      next[1].covered * low[1].total < low[1].covered * next[1].total ? next : low,
    );
    console.log(
      `check-coverage: OK, ${byName.length} area(s), each at or above the ${AREA_FLOOR_PERCENT}% floor; the lowest is ${lowestName}: ${share(lowest)}`,
    );
  } else {
    failed = true;
    for (const [name, count] of under) {
      console.error(`check-coverage: FAIL, ${name}: ${share(count)}, below the ${AREA_FLOOR_PERCENT}% floor`);
      printGaps(name, new Map([...gaps.entries()].filter(([file]) => areaOf(file) === name)));
    }
  }

  if (failed) process.exit(1);
}

main();
