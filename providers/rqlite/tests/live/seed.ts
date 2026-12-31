/** What the live checks and the captured fixtures find in a node: a value of each kind, and an object of each kind. */
import type { Node } from "./node";

const SEED = [
  "CREATE TABLE country(code TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID",
  `CREATE TABLE city(
  id INTEGER PRIMARY KEY,
  country TEXT NOT NULL REFERENCES country,
  name TEXT DEFAULT 'it''s new',
  "founded on" DATE,
  changed DATETIME DEFAULT CURRENT_TIMESTAMP,
  capital BOOLEAN DEFAULT 0,
  area REAL,
  flag BLOB,
  label TEXT GENERATED ALWAYS AS (upper(name)) VIRTUAL,
  UNIQUE (country, name)
)`,
  'CREATE INDEX "by name" ON city(lower(name), area)',
  "CREATE VIEW capitals AS SELECT id, name FROM city WHERE capital",
  "CREATE VIEW broken AS SELECT * FROM gone",
  "CREATE TRIGGER touched AFTER UPDATE OF name ON city BEGIN UPDATE city SET changed = '2026-12-29' WHERE id = new.id; END",
  "CREATE TRIGGER through INSTEAD OF INSERT ON capitals BEGIN INSERT INTO city(country, name) VALUES ('NL', new.name); END",
  "CREATE VIRTUAL TABLE notes USING fts5(body)",
  'CREATE TABLE "od\'d [t]able"("a ""b" INT, parent INTEGER REFERENCES missing, FOREIGN KEY (parent) REFERENCES city)',
  "INSERT INTO country VALUES ('NL', 'Netherlands'), ('TR', 'T\u00fcrkiye')",
  `INSERT INTO city(id, country, name, "founded on", changed, capital, area, flag) VALUES
  (1, 'NL', 'Amsterdam', '1275-10-27', '2026-12-29 10:11:12', 1, 219.32, x'00ff10'),
  (9007199254740993, 'TR', '\u0130zmir', 'long ago', NULL, 0, 1e20, NULL),
  (-9223372036854775808, 'TR', '', '', 1766966400, 2, -0.0, x'')`,
  "INSERT INTO notes VALUES ('hello world')",
];

/** The most rows the numbers table of a large run takes in one statement. */
const PER_STATEMENT = 100_000;

export async function seed(node: Node): Promise<void> {
  for (const statement of SEED) {
    // oxlint-disable-next-line no-await-in-loop -- each statement needs the one before it.
    await node.execute(statement);
  }
}

/** A table `many` of `count` rows. */
export async function seedMany(node: Node, count: number): Promise<void> {
  await node.execute("CREATE TABLE many(n INTEGER PRIMARY KEY, name TEXT, half REAL)");
  for (let from = 0; from < count; from += PER_STATEMENT) {
    const to = Math.min(count, from + PER_STATEMENT);
    // oxlint-disable-next-line no-await-in-loop -- one part after the other.
    await node.execute(
      `WITH RECURSIVE c(n) AS (SELECT ${from + 1} UNION ALL SELECT n + 1 FROM c WHERE n < ${to}) INSERT INTO many SELECT n, 'row ' || n, n / 2.0 FROM c`,
    );
  }
}
