/** The schema of the live check and of the captured catalog, in both dialects: each kind of the tree, and names that could be taken for others. */
export const GOOGLESQL: readonly string[] = [
  "CREATE SCHEMA sales",
  "CREATE TABLE Singers (SingerId INT64 NOT NULL, Name STRING(1024) NOT NULL, Born DATE, Info JSON, Upper STRING(MAX) AS (UPPER(Name)) STORED, Up TIMESTAMP OPTIONS (allow_commit_timestamp=true), Tok TOKENLIST AS (TOKENIZE_FULLTEXT(Name)) HIDDEN, Emb ARRAY<FLOAT32>(vector_length=>3), Qty INT64 NOT NULL DEFAULT (1), CONSTRAINT ck CHECK (Qty > 0)) PRIMARY KEY (SingerId)",
  "CREATE TABLE Albums (SingerId INT64 NOT NULL, AlbumId INT64 NOT NULL, Title STRING(MAX)) PRIMARY KEY (SingerId, AlbumId DESC), INTERLEAVE IN PARENT Singers ON DELETE CASCADE",
  "CREATE TABLE sales.Orders (Id INT64 NOT NULL, SingerId INT64, `select` STRING(5) DEFAULT ('CREATE TABLE Albums (x)'), CONSTRAINT fk_s FOREIGN KEY (SingerId) REFERENCES Singers (SingerId)) PRIMARY KEY (Id)",
  "CREATE TABLE Pairs (A INT64 NOT NULL, B INT64 NOT NULL) PRIMARY KEY (A, B)",
  "CREATE TABLE Refs (Id INT64 NOT NULL, X INT64, Y INT64, CONSTRAINT refs_pair FOREIGN KEY (X, Y) REFERENCES Pairs (B, A)) PRIMARY KEY (Id)",
  "CREATE UNIQUE NULL_FILTERED INDEX AlbumsByTitle ON Albums (Title)",
  "CREATE INDEX sales.OrdersBySinger ON sales.Orders (SingerId DESC) STORING (`select`)",
  "CREATE SEARCH INDEX SingersTok ON Singers (Tok)",
  "CREATE VIEW Names SQL SECURITY INVOKER AS SELECT s.SingerId, s.Name FROM Singers AS s",
  "CREATE CHANGE STREAM AllChanges FOR ALL",
  "CREATE SEQUENCE Seq OPTIONS (sequence_kind='bit_reversed_positive')",
  "CREATE PROPERTY GRAPH G NODE TABLES (Singers KEY (SingerId)) EDGE TABLES (Albums KEY (SingerId, AlbumId) SOURCE KEY (SingerId) REFERENCES Singers (SingerId) DESTINATION KEY (SingerId) REFERENCES Singers (SingerId))",
  "CREATE FUNCTION sales.Twice(x INT64) RETURNS INT64 AS (x * 2)",
  "CREATE MODEL M INPUT (x FLOAT64) OUTPUT (y FLOAT64) REMOTE OPTIONS (endpoint='//aiplatform.googleapis.com/projects/p/locations/l/endpoints/e')",
];

export const POSTGRESQL: readonly string[] = [
  "CREATE SCHEMA sales",
  'CREATE TABLE singers (id bigint NOT NULL, name varchar(1024) NOT NULL, born date, info jsonb, up spanner.commit_timestamp, n numeric, qty bigint NOT NULL DEFAULT 1, "Mixed" text, full_name text GENERATED ALWAYS AS (upper(name)) STORED, CONSTRAINT ck CHECK (qty > 0), PRIMARY KEY (id))',
  "CREATE TABLE albums (id bigint NOT NULL, album_id bigint NOT NULL, title text, PRIMARY KEY (id, album_id)) INTERLEAVE IN PARENT singers ON DELETE CASCADE",
  "CREATE TABLE sales.orders (id bigint PRIMARY KEY, singer bigint, CONSTRAINT fk_s FOREIGN KEY (singer) REFERENCES singers (id))",
  "CREATE TABLE pairs (a bigint NOT NULL, b bigint NOT NULL, PRIMARY KEY (a, b))",
  "CREATE TABLE refs (id bigint PRIMARY KEY, x bigint, y bigint, CONSTRAINT refs_pair FOREIGN KEY (x, y) REFERENCES pairs (b, a))",
  "CREATE UNIQUE INDEX albums_title ON albums (title) WHERE title IS NOT NULL",
  "CREATE INDEX orders_singer ON sales.orders (singer DESC)",
  "CREATE VIEW names SQL SECURITY INVOKER AS SELECT id, name FROM singers",
  "CREATE CHANGE STREAM all_changes FOR ALL",
  "CREATE SEQUENCE seq BIT_REVERSED_POSITIVE",
];
