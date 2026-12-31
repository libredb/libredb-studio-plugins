/**
 * One statement of each kind Manticore and its second process have, over the objects of the seed (seed.ts). The live
 * check sends each on a read-only connection, and compares what the server holds before and after.
 */
export const READS: readonly string[] = `
SELECT * FROM types
SELECT COUNT(*) FROM big WHERE MATCH('word1 fox')
SELECT * FROM (SELECT id, n FROM big ORDER BY n DESC LIMIT 50) ORDER BY n ASC LIMIT 5
SELECT id, WEIGHT() w FROM big WHERE MATCH('word1') OPTION ranker=expr('sum(lcs*user_weight)*1000+bm25'), max_matches=50
SELECT g, COUNT(*) c FROM big GROUP BY g WITHIN GROUP ORDER BY n DESC HAVING c>1 ORDER BY c DESC
SELECT id, KNN_DIST() FROM vectors WHERE KNN(v, 1, (1,2))
SELECT HIGHLIGHT() FROM types WHERE MATCH('fox')
SELECT id FROM columnar1 WHERE MATCH('waker') OPTION fuzzy=1
SELECT types.id, parts.name FROM types INNER JOIN parts ON types.id=parts.tid
SELECT id FROM big WHERE n>5 FACET g
SELECT * FROM information_schema.tables
SELECT 1
SHOW TABLES
SHOW TABLES LIKE 't%'
SHOW DATABASES
SHOW STATUS
SHOW VARIABLES
SHOW CREATE TABLE types
SHOW TABLE types STATUS
SHOW TABLE types SETTINGS
SHOW TABLE columnar1 INDEXES
SHOW TABLE STATUS
SHOW COLUMNS FROM types
SHOW THREADS
SHOW QUERIES
SHOW VERSION
SHOW PLUGINS
SHOW AGENT STATUS
SHOW COLLATION
SHOW CHARACTER SET
SHOW LOCKS
SHOW SOURCES
SHOW MVS
DESC types
DESCRIBE types
DESC rules TABLE
EXPLAIN QUERY types 'red fox'
CALL KEYWORDS('red fox', 'types')
CALL SUGGEST('waker', 'columnar1')
CALL QSUGGEST('waker', 'columnar1')
CALL SNIPPETS('a red fox', 'types', 'fox')
CALL PQ('rules', '{"title":"a fox","n":2}')
`
  .trim()
  .split("\n");

export const WRITES: readonly string[] = `
INSERT INTO types (id, n) VALUES (99, 1)
INSERT INTO nowhere (id, title) VALUES (1, 'a')
REPLACE INTO types (id, n) VALUES (1, 1)
REPLACE INTO parts SELECT id, id FROM types
UPDATE types SET n=1 WHERE id=1
DELETE FROM types WHERE id=1
TRUNCATE TABLE types
DROP TABLE types
DROP TABLE IF EXISTS types, parts
DR/* a */OP TABLE types
/* a */ DROP TABLE types
CREATE TABLE more (title text)
CREATE TABLE more LIKE types WITH DATA
CREATE TABLE more type='distributed' local='types'
ALTER TABLE types ADD COLUMN more int
ALTER TABLE types min_infix_len='3'
OPTIMIZE TABLE types
FLUSH RAMCHUNK types
FLUSH ATTRIBUTES
FREEZE types
ATTACH TABLE types TO TABLE parts
IMPORT TABLE more FROM '/var/lib/manticore/types/types'
BACKUP TABLE types TO '/tmp'
SET GLOBAL net_wait_tm=7
SET autocommit=0
BEGIN
COMMIT
LOCK TABLES types WRITE
KILL 1
CREATE USER 'x' IDENTIFIED BY 'Long-enough-1'
GRANT read ON * TO 'x'
CREATE FUNCTION f RETURNS INT SONAME 'f.so'
CREATE CLUSTER posts
JOIN CLUSTER posts AT '127.0.0.1:1'
SHOW TOKEN
SHOW SETTINGS
SELECT SLEEP(1)
SELECT id FROM types WHERE SLEEP(1)
SELECT id FROM vectors WHERE KNN(v, 1, 'words')
SELECT SNIPPET(title, 'x', 'load_files=1') FROM types
CALL SNIPPETS('/etc/hostname', 'types', 'x', 1 AS load_files)
CALL AUTOCOMPLETE('fo', 'types')
SELECT 1; DROP TABLE types
SELECT 1 /* a **/ ; DROP TABLE types /* */
`
  .trim()
  .split("\n");
