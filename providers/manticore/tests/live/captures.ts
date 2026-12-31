/** The fixtures the tests replay: what a real server answers, over the seed, to one statement of every kind. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ask, type Server } from "./stack";

/** Each with what the package puts behind a search. */
const CAPTURED: readonly string[] = [
  "SELECT VERSION()",
  "SELECT CONNECTION_ID()",
  "SHOW TABLES",
  ...["types", "columnar1", "vectors", "1st", "ünï", "rules", "every", "missing"].flatMap((name) => [
    `DESC \`${name}\` TABLE`,
    `SHOW TABLE \`${name}\` INDEXES`,
    `SHOW TABLE \`${name}\` STATUS`,
    `SHOW CREATE TABLE \`${name}\``,
  ]),
  "SHOW STATUS",
  "SHOW THREADS OPTION columns=400",
  "SHOW VERSION",
  "SHOW SOURCES",
  "SHOW INDEX FROM types",
  "SHOW VARIABLES",
  "SELECT * FROM types ORDER BY id ASC LIMIT 0,100;SHOW META",
  "SELECT id, id, n AS n FROM types ORDER BY id ASC LIMIT 0,100;SHOW META",
  "SELECT id, 1e30*1e30*n x, -1e30*1e30*n y, ln(-1.0) z FROM types WHERE id=1 LIMIT 0,100;SHOW META",
  "SELECT types.id, parts.name, types.n FROM types LEFT JOIN parts ON types.id=parts.tid ORDER BY id ASC LIMIT 0,100;SHOW META",
  "SELECT id FROM big WHERE MATCH('fox') LIMIT 2;SHOW META",
  "SELECT id FROM big ORDER BY id ASC LIMIT 0,3 OPTION max_matches=2;SHOW META",
  "SELECT id FROM types ORDER BY id ASC LIMIT 0,2 FACET n ORDER BY COUNT(*) DESC FACET b;SHOW META",
  "SELECT * FROM columnar1 WHERE MATCH('waker') LIMIT 0,10 OPTION fuzzy=1;SHOW META",
  "SELECT * FROM information_schema.tables",
  "SELECT id FROM types WHERE id='1' LIMIT 0,10;SHOW META",
  "SELECT id FROM missing LIMIT 0,10;SHOW META",
  "SELECT id FROM big ORDER BY n LIMIT 0,10;SHOW META",
  "SELECT id FROM big LIMIT 5000,10;SHOW META",
  "SELCT 1",
  "CALL SUGGEST('waker', 'columnar1')",
  "CALL KEYWORDS('red fox', 'types')",
  'CALL PQ(\'rules\', \'{"title":"a fox","n":2}\', 1 AS query)',
  "EXPLAIN QUERY types 'red fox'",
  "UPDATE types SET n=8 WHERE id=3",
  "UPDATE types SET title='x' WHERE id=3",
  "KILL 999999999",
];

export async function capture(server: Server): Promise<void> {
  const found: { sql: string; status: number; text: string }[] = [];
  for (const sql of CAPTURED) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, as they build on the same rows.
    found.push({ sql, ...(await ask(server, sql)) });
  }
  const path = join(import.meta.dir, "..", "fixtures", `manticore-${server.version}.json`);
  writeFileSync(path, `[\n${found.map((each) => `  ${JSON.stringify(each)}`).join(",\n")}\n]\n`);
}
