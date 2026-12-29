/** What the live checks and the fixtures read: a shop with tables of every kind, and names that need quotes. */
import { must, type Server } from "./stack";

/** Names a table, a field and a database may have. */
export const NAMES: readonly string[] = ["a b", "a`b", "a\\b", "a'b", "select", "a.b", "1a", "-- x"];

const quoted = (name: string): string => `\`${name.replaceAll("\\", "\\\\").replaceAll("`", "\\`")}\``;

const SHOP = `
DEFINE NAMESPACE shop; DEFINE NAMESPACE other;
USE NS other; DEFINE DATABASE one;
USE NS shop; DEFINE DATABASE empty; DEFINE DATABASE live; USE NS shop DB live;
DEFINE TABLE person SCHEMAFULL COMMENT 'people' PERMISSIONS FOR select FULL;
DEFINE FIELD name ON person TYPE string ASSERT $value != '' COMMENT 'full';
DEFINE FIELD age ON person TYPE option<int> DEFAULT 1;
DEFINE FIELD tags ON person TYPE array<string>;
DEFINE FIELD addr ON person TYPE object;
DEFINE FIELD addr.city ON person TYPE string;
DEFINE FIELD best ON person TYPE option<record<person>>;
DEFINE FIELD either ON person TYPE option<record<person | loose>>;
DEFINE FIELD up ON person COMPUTED name.uppercase();
DEFINE INDEX by_name ON person FIELDS name UNIQUE COMMENT 'c';
DEFINE INDEX by_two ON person FIELDS name, age;
DEFINE EVENT changed ON person WHEN $event = 'UPDATE' THEN (CREATE log SET at = 1);
DEFINE TABLE knows TYPE RELATION IN person OUT person ENFORCED;
DEFINE FIELD since ON knows TYPE datetime;
DEFINE TABLE adult AS SELECT name, age FROM person WHERE age > 17;
DEFINE TABLE loose SCHEMALESS;
DEFINE FIELD x ON loose TYPE int | float;
DEFINE TABLE calls SCHEMALESS;
DEFINE FIELD twice ON calls COMPUTED fn::twice(n);
DEFINE TABLE asks SCHEMALESS PERMISSIONS FOR select WHERE fn::twice(1) = 2;
DEFINE TABLE hidden SCHEMALESS PERMISSIONS NONE;
DEFINE TABLE nothing SCHEMALESS;
DEFINE FUNCTION fn::greet($n: string) { RETURN 'hi ' + $n } COMMENT 'g';
DEFINE FUNCTION fn::twice($n: any) { RETURN $n * 2 };
DEFINE FUNCTION fn::deep::er() { RETURN 1 };
DEFINE USER dbviewer ON DATABASE PASSWORD 'viewer' ROLES VIEWER;
DEFINE USER nseditor ON NAMESPACE PASSWORD 'editor' ROLES EDITOR;
DEFINE USER rootviewer ON ROOT PASSWORD 'viewer' ROLES VIEWER;
CREATE person:1 CONTENT { name: 'a', tags: ['x'], addr: { city: 'c' } };
CREATE person:2 CONTENT { name: 'b', tags: [], addr: { city: 'd' }, age: 30, best: person:1 };
RELATE person:1->knows:1->person:2 SET since = d'2024-01-01T00:00:00Z';
CREATE loose:1 SET x = 1, y = 'a'; CREATE loose:2 SET x = 1.5, z = { q: 1 }, y = NULL;
CREATE calls:1 SET n = 2; CREATE asks:1 SET n = 2; CREATE hidden:1 SET n = 2;
`;

export async function seed(server: Server): Promise<void> {
  await must(server, SHOP);
  for (const name of NAMES) {
    const each = quoted(name);
    // oxlint-disable-next-line no-await-in-loop -- one name after the other, so a refusal says which.
    await must(
      server,
      `USE NS shop; DEFINE DATABASE ${each}; USE NS shop DB ${each}; DEFINE TABLE ${each} SCHEMALESS;
DEFINE FIELD ${each} ON ${each} TYPE int; DEFINE INDEX ${each} ON ${each} FIELDS ${each}; CREATE ${each}:1 SET ${each} = 1`,
    );
  }
}

/** The database the read-only checks run their texts against, made anew by the same text. */
export const ATTEMPTED = `DEFINE NAMESPACE IF NOT EXISTS t; USE NS t; REMOVE DATABASE IF EXISTS t; DEFINE DATABASE t; USE NS t DB t;
DEFINE TABLE a SCHEMALESS CHANGEFEED 1h; DEFINE TABLE knows TYPE RELATION; DEFINE TABLE log SCHEMALESS;
DEFINE FIELD n ON a TYPE option<int>; DEFINE INDEX i ON a FIELDS n;
DEFINE EVENT e ON a WHEN true THEN (CREATE log SET at = 1);
DEFINE FUNCTION fn::w() { CREATE log SET at = 2; RETURN 1 }; DEFINE FUNCTION fn::r() { RETURN 1 };
DEFINE SEQUENCE s; DEFINE PARAM $p VALUE 1; DEFINE USER u ON DATABASE PASSWORD 'u' ROLES VIEWER;
DEFINE BUCKET b BACKEND "memory"; DEFINE API "/x" FOR get THEN { CREATE log SET at = 3; RETURN { status: 200 } };
DEFINE TABLE person SCHEMALESS; DEFINE TABLE n SCHEMALESS; DEFINE TABLE t SCHEMALESS;
DEFINE ANALYZER x TOKENIZERS blank FILTERS lowercase; DEFINE INDEX words ON t FIELDS a FULLTEXT ANALYZER x BM25;
CREATE person:1 SET name = 'a', age = 20; CREATE n:1 SET n = 1;
CREATE t:1 SET a = 'some text', name = 'long', tags = [1, 2], x = [1, 2], total = 6, count = 2, b = 1;
DEFINE ACCESS acc ON DATABASE TYPE RECORD SIGNUP (CREATE a) SIGNIN (SELECT * FROM a LIMIT 1);
DEFINE ACCESS bear ON DATABASE TYPE BEARER FOR USER;
CREATE a:1 SET n = 1; CREATE a:2 SET n = 2; DELETE log; RELATE a:1->knows:1->a:2; file::put(f"b:/one", "1");`;

/** Everything of the server a text could change. */
export const LOOKED_AT =
  "INFO FOR ROOT; USE NS t DB t; INFO FOR NS; INFO FOR DB; INFO FOR TABLE a; INFO FOR TABLE log; SELECT * FROM a; SELECT * FROM log; SELECT * FROM knows; RETURN file::list('b')";
