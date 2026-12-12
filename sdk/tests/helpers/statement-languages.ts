import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { absentReading } from "@libredb/provider-sdk/absent-readings";

/** What an engine's grants state of its statement language, `null` for none. */
type Speaker = { readonly engine: string; readonly statementLanguage: string | null };

/**
 * The statement languages one engine alone speaks, read over every engine of every provider package's manifest
 * (`providers/<name>/libredb-provider.json`, `/engines/<i>/grants/grants/statementLanguage`, read at its absent
 * reading where a grant leaves it out).
 */
export function singleEngineStatementLanguages(): Set<string> {
  const providers = path.join(import.meta.dir, "../../../providers");
  const speakers: Speaker[] = [];
  for (const directory of readdirSync(providers)) {
    const manifest = JSON.parse(readFileSync(path.join(providers, directory, "libredb-provider.json"), "utf8")) as {
      engines: { id: string; grants: { grants: { statementLanguage?: string } } }[];
    };
    for (const engine of manifest.engines) {
      speakers.push({
        engine: engine.id,
        statementLanguage:
          engine.grants.grants.statementLanguage ?? absentReading("engines[].grants.grants.statementLanguage"),
      });
    }
  }
  const engines = new Map<string, Set<string>>();
  for (const { engine, statementLanguage } of speakers) {
    if (statementLanguage === null) continue;
    engines.set(statementLanguage, (engines.get(statementLanguage) ?? new Set<string>()).add(engine));
  }
  return new Set([...engines].filter(([, spoken]) => spoken.size === 1).map(([language]) => language));
}
