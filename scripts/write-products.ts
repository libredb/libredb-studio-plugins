#!/usr/bin/env bun
/**
 * Writes what the repository derives from the manifests and `catalog/product-facts.json` (scripts/release/products.ts):
 * the ids `catalog/product-ids.json` does not record yet, the list of README.md, and the generic icon of an engine that
 * has no logo file, with its line in `catalog/logo-sources.json` (scripts/release/logos.ts). It also puts the facts
 * themselves into their form, a line for each product and all of them sorted. It never overwrites a logo,
 * and it writes nothing when the facts are refused or a recorded id is gone or names another product.
 *
 * Run: bun run products:write
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  GENERIC_ICON,
  LOGO_SOURCES_FILE,
  LOGOS_DIRECTORY,
  logoSourcesText,
  missingIcons,
  readLogoSources,
} from "./release/logos";
import {
  factsText,
  idRecordText,
  nextIdRecord,
  PRODUCT_FACTS_FILE,
  PRODUCT_IDS_FILE,
  productRows,
  readIdRecord,
  readProductFacts,
  withPackageList,
  workspaceProviders,
} from "./release/products";

/** Runs the command over the repository at `root`; answers its exit code. */
export function main(argv: readonly string[], root: string, log: (line: string) => void): number {
  if (argv.length > 0) {
    log("Usage: bun scripts/write-products.ts");
    return 2;
  }
  const read = (file: string): string => readFileSync(path.join(root, file), "utf8");
  try {
    const providers = workspaceProviders(root);
    const facts = readProductFacts(read(PRODUCT_FACTS_FILE), providers);
    const rows = productRows(providers, facts);
    const record = idRecordText(nextIdRecord(readIdRecord(read(PRODUCT_IDS_FILE)), rows));
    const readme = withPackageList(read("README.md"), providers);
    const icons = missingIcons(
      root,
      rows,
      providers.map(({ manifest }) => manifest),
    );
    const drawn = Object.fromEntries([...icons.keys()].map((id) => [id, GENERIC_ICON]));
    const sources = logoSourcesText({ ...readLogoSources(read(LOGO_SOURCES_FILE)), ...drawn });
    writeFileSync(path.join(root, PRODUCT_FACTS_FILE), factsText(facts));
    writeFileSync(path.join(root, PRODUCT_IDS_FILE), record);
    writeFileSync(path.join(root, "README.md"), readme);
    writeFileSync(path.join(root, LOGO_SOURCES_FILE), sources);
    mkdirSync(path.join(root, LOGOS_DIRECTORY), { recursive: true });
    for (const [id, icon] of icons) {
      writeFileSync(path.join(root, LOGOS_DIRECTORY, `${id}.svg`), icon);
      log(`drew ${LOGOS_DIRECTORY}/${id}.svg`);
    }
  } catch (error) {
    log((error as Error).message);
    return 1;
  }
  log(`wrote ${PRODUCT_FACTS_FILE}, ${PRODUCT_IDS_FILE} and the list of README.md`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), path.resolve(import.meta.dir, ".."), (line) => console.log(line));
}
