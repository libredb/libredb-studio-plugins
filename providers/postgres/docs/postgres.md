# PostgreSQL

`@libredb/provider-postgres` connects LibreDB Studio to PostgreSQL and to servers that speak its wire protocol, through the `pg` driver.
The manifest's `compatibility` lists each product it was probed against, with what differs there: PostgreSQL 18.4, Citus, CockroachDB, Materialize, RisingWave, OrioleDB, TimescaleDB, YugabyteDB, Apache Cloudberry, Greenplum 7, AlloyDB Omni, ParadeDB, Percona Distribution for PostgreSQL, Neon, Supabase, PostGIS, pgvector and Apache AGE.

## Connection fields

The manifest's fields are `host`, `port`, `user`, `password`, `database` and `connectionString`, with port 5432 by default.

- `connectionString`: a `postgres://` or `postgresql://` URL, read on its own as `pg` reads it, naming the server, the user, the password and the database itself, so Host is not required beside it; only the connection parameters `pg` reads from a string are handed on from it, and a pool or socket option written in it leaves the pool and its socket as Studio sets them.
- `host`: required when there is no connection string.
- `database`: optional; a connection on its own fields that names none reaches the whole server: it opens the maintenance database, `postgres`, or `template1` when `postgres` is not the role's, and lists the databases the role can connect to.
  Studio can fill `database` from the server's own list of those databases.
  Materialize and RisingWave need a database named: with none, Materialize 26.40.0 opens the connection and refuses the list (`unrecognized privilege type: "CONNECT"`), and RisingWave 3.0.4 opens no connection, since it has neither `postgres` nor `template1`.
- A field of the wrong type is refused by name.

The user, password, host, port, database and TLS mode of a connection come only from the connection: its fields, or its connection string.
Where a connection does not state them, the startup options, replication, binary transfer, client encoding and TLS negotiation follow the environment Studio is started with (`PGOPTIONS`, `PGREPLICATION`, `PGBINARY`, `PGCLIENT_ENCODING` and `PGSSLNEGOTIATION`), so an operator can set them for every PostgreSQL connection.

Every session announces `application_name` `libredb-studio`.
Each statement runs under the server's `statement_timeout`, 60 seconds where the open names none.
A pasted `postgres://` or `postgresql://` URL fills the form through the package's paste reader (`src/paste.ts`).

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full` (`src/connection.ts`):

| Mode | Encrypted | Certificate verified |
|---|---|---|
| `disable` | No | No |
| `require` | Yes | No |
| `verify-system` | Yes | Yes, against the runtime's trust store |
| `verify-ca`, `verify-full` | Yes | Yes, against the CA the connection carries, or the runtime's trust store where it carries none |

Where the connection states no TLS mode, a host whose name holds `supabase`, `render`, `neon`, `planetscale`, `aws`, `azure`, `gcp` or `cloud` is encrypted without verification, and any other host opens without TLS.
A connection string's own TLS parameters, `sslmode`, `ssl` and `sslnegotiation`, are refused where the panel chooses a mode that encrypts; where it chooses none, or `disable`, the string's TLS decides (`assertConnectionStringAdmitted` in `src/connection.ts`).
An SSH tunnel is offered.

## What it supports

- The console runs statements with bound parameters and in read-only mode, offers cancel, transactions and ending a query scope (`calls.console`).
- The object tree covers one container level, the schema, and seven kinds: table, view, materialized view, sequence, function, procedure and trigger; functions and procedures accept source edits.
- Maintenance: Vacuum, Analyze and Reindex on one table or the whole database, and Terminate Backend (`pg_terminate_backend`).
- A session that opens in a `DateStyle` other than ISO, whether the server, the database, the role or the connection's own startup options name it, is switched to ISO, and the agent's read-only statements are switched inside their own transaction; the server then also writes ISO wherever it casts a date to text in that session, in text that a statement stores and in a comparison with a date kept as text too, unless a function sets a `DateStyle` of its own, and the order in which it reads typed input stays; where the server refuses the switch, the connection, or the agent's statement, fails with the server's reason.
- The seven monitoring panels and pool statistics.
- Cancel first sends `pg_cancel_backend`; where a server refuses it or answers false, as CockroachDB, Materialize and RisingWave do (`src/wire-cancel.ts`), it sends the protocol's CancelRequest and answers true only once the run has ended.
- A COMMIT from the transaction controls that the server answers with a rollback, as PostgreSQL does once a statement of the transaction has failed, is raised as an error; a COMMIT typed as a statement in such a transaction raises none, and only ends it.
- A transaction left open is rolled back five minutes after its BEGIN.
- A statement the server refuses is raised with the place the server gives its fault, converted from the characters it counts, or the bytes in a `SQL_ASCII` database, to UTF-16 code units; a fault the server meets while it runs the body of a function or of a `DO` block has none, outside the few cases below.
  In a few cases the server counts in a text of its own, and the error does not say that it does.
  Such a text is the `PREPARE`, where an `EXECUTE` makes the server analyse that statement again; the definition of an index or of extended statistics that it rebuilds for an `ALTER COLUMN ... TYPE`; and, from PostgreSQL 14 on, a type name that it reads while the statement runs, as `to_regtype` does.
  Where such a number lies inside the statement, the place is wrong, and `psql` draws its caret there too; where it lies past the end, no place is stated.
- Where the server places the fault of a function or procedure edit that it refuses, at the preview or at the apply, the refusal states that place as a line and a column of the edited text, converted the same way over the whole text that was sent.
  For a text that ends too early the server gives a place past its last character, and the refusal then says that the place is outside the text, with no line and no column.
- A `timestamptz` arrives as a `Date`, or as its ISO string in UTC with six digits once a value of its column has microseconds; an infinity, a year before 1 or past 9999, and any value under a `DateStyle` other than ISO arrive as the server's own text, which the grid sorts by its characters.
- A `json` or `jsonb` document arrives parsed, except the document `null`, which arrives as its text; an integer past 2^53 in it arrives as its digits in a string, and a number of more digits than a double keeps as the nearest double.
  Where a document that is an object or an array holds such a number, the result carries the server's own text of the document too, which a LibreDB Studio that reads it writes in the grid and in its CSV, Markdown, HTML and SQL INSERT exports; a JSON export is written from the parsed document.
  The elements of a `json[]` or a `jsonb[]` carry no text, so every export writes such an integer in one as a JSON string.
  A document that is itself one number carries none either, and a column of such integers sorts by their characters.
  An answer keeps no more texts once they and their documents pass 32 MiB, and carries none where a rewrite rule adds a second read to one of its commands.
- Where the documents and arrays of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns.
  Parsed, they could take many times the size of that text.
- An element of a `numeric[]` arrives as a number, and as its text where a double does not keep its digits.
- A result is read from the server as Studio asks for its rows (`src/reading.ts`), so a large one takes no more memory than the page that shows it.
  One that ends within 256 KiB and 10,000 rows is answered whole; of a larger one the server keeps the rows nobody has asked for yet, and the few that wait here do so as the server sent them, unread.
  The statement is read to its end even where its page is full early, and those rows are dropped, since a statement may still write after its last row: the page of such a one is answered once the statement has ended, and Cancel ends it sooner.
  Of a text of several statements, or a command that rewrite rules add reads to, the later results are kept only while they are as small together, and past that they are counted; every instant of a `timestamptz` column that can hold microseconds is written with six digits in a large result, since a row that has some may still come.
- Of a row of 1 MiB and more the package says how large it is before it reads it, and one that nobody will see is passed over (`src/messages.ts`).
  Its bytes have memory of their own, which is given back once the row is read: until then each value stands there twice.
- A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it or the statement still runs after a `query_timeout` of the connection string gave up on it: the kernel keeps a receive buffer of up to 32 MiB for such a connection, which counts as Studio's memory.
  What a `SET` or a temporary table left in that session ends with it, as it does where the pool closes an idle connection.
- Slow queries are read from `pg_stat_statements`, in the column names the installed version of the extension has: PostgreSQL 13 ships the one that renamed them.
- The sessions panel names who a session's statement says sent it, where a comment of the sending tool says so: an application or an agent, a page, a job or a tool, and what else the comment says.
  An empty value of the comment is left out, and one longer than 128 characters is cut.
  Values in single quotes are decoded where they hold percent signs, and a plus sign is a blank in a comment that encodes a sign so.
  It is read from a block comment in front of the statement or at its end, such as `/*application='shop',route='%2Forders'*/`, `/* {"app": "dbt", ...} */` or `/*application:shop,controller:orders*/`, and the statement is shown without it (`readStatementSender` in `@libredb/provider-sdk/sql`).
  A comment that names nobody, a hint, a comment behind `--`, one between two words, two comments that each name a sender, and a comment of more than 4,096 characters or 32 pairs name none, and the statement is then shown with them.
  The statement says this of itself, and nothing checks it.
  A statement that was copied with its comment names its first sender, and one that was prepared once keeps the comment it was prepared with.
  An idle session keeps its last statement, so its sender is the one of that statement.
- A session without a sender means that its statement names nobody, that the server kept only the statement's beginning, or that the statement was not read to its end: it holds more than 64 block comments, or a quote behind a backslash in front of the comment, as in `LIKE $1 ESCAPE '\'`, where a setting decides whether the string ends.
  PostgreSQL keeps the first 1,023 bytes of a session's statement as it comes, and `track_activity_query_size` sets more.
  The package reads a statement of up to 64 KiB whole where it ends in a comment, and the first 4,096 characters of any other, so the comment at the end of a longer one is not read.
- Slow queries are shown without such a comment and name nobody: `pg_stat_statements` keeps one text for every call of a statement, with the comment of whoever called it first.
  On an older server, such as PostgreSQL 12, a statement such as `COMMIT` has a row for each comment it came with, and those rows read the same here.
- The manifest's `discovery` recognises the `postgres`, `postgis/postgis`, `timescale/timescaledb`, `timescale/timescaledb-ha`, `pgvector/pgvector` and `apache/age` container images, and its `resourceDiscovery` maps CloudNativePG, EDB Postgres for Kubernetes and Crunchy PGO clusters (`src/resource-discovery.ts`).

## Maintenance probe caching

Outside the agent read-only profile, opening a session measures which maintenance statements (`VACUUM ANALYZE`, `ANALYZE` and `REINDEX`) the server's grammar accepts by sending them inside an aborted transaction block.
Measured maintenance capabilities are cached in process memory and shared across sessions within the same Studio process, with a bounded maximum of 128 entries and LRU eviction.
Each cache entry is keyed by the effective server host, effective port, `client.database` and the complete `version()` text read on the same client.
Through an SSH tunnel the key uses the tunnel's far end (`ctx.tunnelFarEnd`) rather than the local forward, and directly it uses `client.host` and `client.port`, without storing credentials or the raw connection string.
Only fully measured results (where every unsupported placement came from a `42601` or `0A000` grammar refusal) and `MAINTENANCE_UNMEASURED` (for example on RisingWave, where `BEGIN` opens no transaction block) are cached and reused across subsequent connections.
If a probe returns `undefined` or encounters an unexpected error while the transaction stays aborted (such as a query timeout, refused `BEGIN` or reset connection), nothing is cached and the next connection retries the probe.
The first connection to each server identity in a Studio process still runs the maintenance probe and can write maintenance-probe `ERROR` lines to the server log, while subsequent connections reuse the cached result without repeating those probe statements.
Behind a connection pooler or load balancer that routes the same endpoint to different backend servers, endpoint-based cache keys cannot guarantee identical backend identity, though differing `version()` texts still separate heterogeneous backends.
Under the agent read-only profile, no maintenance probes are executed and the cache is neither read nor populated.

## Transactional DDL detection

Each session uses the full result of the existing `SELECT version() as version` before the maintenance cache lookup, including on a cache hit.
Detection adds no queries, reads no settings and creates no objects.
It does not change ordinary transaction support or DML rollback.

The session omits `transactionalDdl` for recognised native and hosted PostgreSQL builds.
After `PostgreSQL` and a release, a number or a development, beta or release candidate build such as `19devel`, `19beta2` or `19rc1`, the Unix form gives the build target, compiler and bit width, and the Windows form gives the Visual C++ build and bit width.
An optional tag may name Debian, Ubuntu or Raspbian with its package version, Homebrew, Postgres.app or a lowercase hexadecimal revision of 7 to 40 digits.
It stands after the release, or after the target in the Debian packages of PostgreSQL 9.6 and older.
The [compatible builds reviewed in PR #474](https://github.com/libredb/libredb-studio-plugins/pull/474) also keep the manifest behaviour when the release identifies Percona Server for PostgreSQL, OrioleDB, Greenplum Database or Apache Cloudberry (also reported as Cloudberry Database).
Older Percona builds may identify themselves solely as `- Percona Distribution`.
OrioleDB beta builds may repeat the PostgreSQL release immediately after the build timestamp.
Greenplum accepts a `commit:` build identifier with 40 lowercase hexadecimal digits, optionally followed by ` Open Source` inside the parentheses.
Greenplum and Cloudberry may include a compilation timestamp after the bit width.
On Greenplum a given name and surname initial may follow that timestamp.
The full text must contain no control characters or markers for CockroachDB, YugabyteDB (including `-YB-`), RisingWave or Materialize.
A server that reports exactly the same text as native PostgreSQL cannot be distinguished this way.

All other sessions state `transactionalDdl: "not-guaranteed"`, including unknown servers, CockroachDB and YugabyteDB regardless of settings, failed or inconclusive reads, and the agent read-only profile, which skips this probe.
See the [measurements and agreed policy](https://github.com/libredb/libredb-studio/issues/3870#issuecomment-8077796945).
The fixtures in `tests/unit/transactional-ddl.test.ts` cite native and hosted build strings, including Aurora, RDS, Azure Database for PostgreSQL, Google Cloud SQL, Neon and Supabase.

## What it refuses

- The answer of a text holding a `COPY ... TO STDOUT`: the statement runs, but its rows come outside a query result.
- A row larger than 64 MiB, once a page asks for it: none can show it, and the refusal says how to read a part of it.
  Its statement runs to its end first, so a transaction it runs in goes on, and where the statement fails after that row, its own failure is the answer.
- A server that asks for a sign-in the driver does not know, such as GSSAPI: the connection is closed and the call that opened it fails, naming the number the server asked with.
  A message of any other kind that the driver cannot read, such as an error whose fields do not end, ends its connection the same way.
- A connection string beside an SSH tunnel, before any socket opens: `pg` would dial the address the string names, past the tunnel.
- A connection string that names a certificate or key file with `sslrootcert`, `sslcert` or `sslkey`: the CA, the client certificate and the client key are set in the SSL / TLS settings.
- A connection that states no user, and a connection string that names no host, before anything is dialled.
- A connection that states no password, when the server asks for one; the refusal says where the password is stated.
- A connection string's `sslmode`, `ssl` or `sslnegotiation` beside a panel mode that encrypts.
- A Unix socket path as the host: every socket dials over TCP through Studio's egress service, and an open handed no egress service is refused before anything is dialled.
- On a connection that names no database: a statement, a read-only statement, a transaction and a maintenance run, until a database is chosen.
- A read-only statement on a session not opened under the agent read-only profile.
- A read-only statement that names a function which may do more than read, before it is sent; "Agent statements" below states the rule.
- An agent session whose role is a superuser or holds `pg_read_server_files`, `pg_write_server_files` or `pg_execute_server_program`, or, on a server that has external tables, may INSERT into one or into a foreign table that takes rows, or whose privileges the check cannot read.
- An object edit whose text PostgreSQL parses as more than one statement.

## Measured against a live server

Five live checks drive the package's session against a container each starts itself:

- `tests/live/postgres-read-only-live.ts`, on `postgres:16-alpine`: under the agent profile an INSERT is refused by the read-only transaction, `SELECT 1; SELECT 2` is refused as multiple commands, `COPY (SELECT 77) TO STDOUT` is refused by the session, the fault of a statement with a misspelt column is placed at that column, another session of the same role outlives every spelling the check holds of a call that ends it, a plain call of that function is refused where a schema ahead of `pg_catalog` shadows the `=` operator too, reads that call a function which only reads answer, the agent's own column read names the labels of an enumeration and the type of an array, its statement for the values of columns lists the ones it may and no other, and the seeded rows are unchanged.
- `tests/live/cockroachdb-read-only-live.ts`, on `cockroachdb/cockroach:v26.4.1`: under the agent profile each spelling the check holds of a call that reads with its owner's rights is refused, the ones only CockroachDB takes among them, ordinary reads answer, the agent's own column read names the labels of an enumeration and the type of an array, and its statement for the values of columns runs and lists none.
- `tests/live/postgres-held-session-live.ts`, on `postgres:17`: a transaction whose session the server ends, during a statement, between statements or by `idle_in_transaction_session_timeout`, is reported lost, a COMMIT the server already ran stays committed, a COMMIT after a failed statement is raised as an error and stores no row, and every failure reaches the caller as an error.
- `tests/live/postgres-large-result-live.ts`, on `postgres:18-alpine`: a page of a million rows is read under Node with an old space of 96 MiB, a statement that writes after its last row has written once ten of its rows were read, a cancel ends one whose rows are read to nobody, a failure after half a million rows is the statement's own, a text that fails inside its own `BEGIN` is rolled back at the end of its scope, of twenty values of 30 MiB one is read and the others are passed over, as one of 100 MiB past the page is, a value of 100 MiB that is asked for is refused by name, in a `COPY ... TO STDOUT` too, inside a transaction that goes on, and the session answers its next statement after each.
- `tests/live/postgres-metadata-session-live.ts`, on `postgres:18-alpine`: while editor statements hold every connection of the editor's pool, a tree listing, a session kill, the seven dashboard panels and a health check on the metadata session each answer within 1,000 ms; and a statement another client runs with the comment of a sending tool, in front, at the end, prepared and then idle, is listed without the comment and with its sender.

## Security notes

**Agent statements.** Under the agent read-only profile each statement runs alone inside `BEGIN READ ONLY` with a transaction-local `statement_timeout`, on the extended query protocol, whose Parse refuses a text of more than one command before anything runs; the transaction is always rolled back and the client reset with `DISCARD ALL`.
A read-only transaction does not stop `COPY ... TO PROGRAM`, a server file write or `pg_read_file()`, so the role is checked at open: a superuser, or a role holding `pg_read_server_files`, `pg_write_server_files` or `pg_execute_server_program`, is refused.
The role is read once, at open, so a right granted later holds for a session that is already open.
The check names every catalog function, relation and operator in `pg_catalog`, so a `search_path` cannot shadow them.
What an admitted SELECT may read is bounded only by the role's grants.
How much of it is answered is bounded by the caller's row and byte budgets, and a document or an array that is shown as the server's own text counts as that text.
Its rows are held as the server sent them until the statement ended, and their values are made then.

A read-only transaction does not stop a function that acts outside it either, on another session, on the server or over a connection of its own.
So the functions a statement names are first looked up in `pg_proc`, inside its own transaction, and a statement that names one of these is refused and never sent:

- a `VOLATILE` function of the server or of an extension, unless it is on the package's list of those that only read (`src/reading-functions.ts`);
- a `VOLATILE` function of the database's own that runs with its owner's rights (`SECURITY DEFINER`) or is written in an untrusted language; one that only reads can be declared `STABLE`;
- `crosstab`, `connectby` and `xpath_table`, which run a statement given to them as a text;
- PostGIS's `ST_FindExtent`, `ST_MapAlgebra`, `ST_MapAlgebraExpr`, `ST_MapAlgebraFct`, `ST_MapAlgebraFctNgb`, `ST_ValueCount`, `ST_ValuePercent`, `TotalTopologySize`, `standardize_address` and `debug_standardize_address`, and `_ST_MapAlgebra` and `_ST_ValueCount` behind them, which run a name, an expression or a function given to them; a form of these that takes a raster alone is refused with them.

The name decides: one before a parenthesis stands for every function of that name in the database, in whatever schema, and one after a dot, as in `x.f`, for those the search path finds.
The alias of a table with a list of columns, as in `AS v(a)`, counts as such a name too.
The estimate of a plan is checked too, since the planner runs a `STABLE` function to estimate with.
Refused without a lookup are:

- the word `DO`, and a call that does not name its function, as CockroachDB's `[FUNCTION 100121]()` does not;
- a name before a parenthesis that holds anything but ASCII letters, digits, `_` and `$`, in quotes too, since CockroachDB takes such names for others: `pg_try_advısory_lock`, with a dotless i, and `"pg_catalog.pg_try_advisory_lock"`, quoted as one name, are both `pg_try_advisory_lock` there;
- a text that servers read differently: a comment that begins right after another character than white space, a carriage return without a line feed in a `--` comment, an odd number of backslashes right before a quote in a text, a name in Unicode escapes, and a dollar quoted text whose tag has a character outside ASCII.

CockroachDB's `pg_proc` leaves functions of its `crdb_internal` out, so a call into that schema is refused unless the function is on the list, and so is every call while the `search_path` holds the schema.

What the catalog declares is taken at its word.
A function of the database's own runs as it is written where it is `STABLE` or `IMMUTABLE`, or in a trusted language with its caller's rights, as SQL and PL/pgSQL are, and so do a view, an operator and a cast, whatever they call.
The boundary for those is a role of the agent's own, with `EXECUTE` on what it needs and no rights over another role's sessions.
A statement that is no read and that a read-only transaction lets through, as CockroachDB does with `CANCEL SESSION`, is refused by the host's own check of the statement, not by the package.

**External tables.** On a server that has them, Greenplum and Apache Cloudberry among the listed products, the agent needs a role without INSERT on external tables and on foreign tables that take rows.
A role that holds that right on one of them is refused at open, whether the right is its own, inherited or granted to `PUBLIC`, and on a single column as well; a role with SELECT alone opens.
This query, run in the connection's database, lists the tables behind the refusal, for the role named in it:

```sql
SELECT c.oid::regclass AS table_name
FROM pg_catalog.pg_class c
WHERE c.relkind = 'f'
  AND has_any_column_privilege('agent_role', c.oid, 'INSERT')
  AND (pg_relation_is_updatable(c.oid, false) & 8) <> 0;
```

Revoke the right where it was granted: from the role, from a role it is a member of, or from `PUBLIC`; the owner of a table needs another owner in its place.
The check asks first whether the server has the function `pg_catalog.pg_exttable()`, and reads `pg_class` only where it does.
Where the server refuses that read, as when `pg_class` is closed to the role, the right is unverified and the session is refused with the server's message.
PostgreSQL has no external tables, so rights on its foreign tables refuse no role, and the check reads no catalog table there.

**Values of columns.** Where a connection's owner lets them go to the agent's model, one statement lists the values of the text columns that hold few different ones.
It reads `pg_stats`, the statistics `ANALYZE` keeps, and no table, so a table that was never analysed has none, and the list is as old as the last `ANALYZE`.
A column is listed only where those statistics hold as many values as they count, and never where `n_distinct` was set by hand.
`ANALYZE` reads a sample of the rows and keeps a value there only when it met it more than once.
So a value that stood on one row only at the last `ANALYZE` is never listed, one that repeated can be, whatever it is, a person's name or address among them, and a rare one can be missing.
A column the role may not read, a table in a schema it may not use and a table whose row security holds for it are left out.
A table with partitions or children is listed with the values of all of them together, as they were at its own last `ANALYZE`, which autovacuum does not run for a partitioned table.
It is left out where one of them is a foreign table, since `ANALYZE` reads that one with the owner's account on the other server.
CockroachDB 26.4.1 runs the statement and lists nothing, since its `pg_stats` is empty.

**Object edits.** Before an edit plan is built, the submitted text is parsed as a named prepared statement inside a transaction block already aborted by `SELECT 1/0`, so the server plans and runs nothing; a text it parses as more than one statement is refused.
At apply, the package counts the results of the four-statement unit it sent, and a different count answers `interrupted` with `committed: "unknown"`, never `applied`.
The count says how many statements ran, not which.

**Whole-server connections.** A connection that names no database lists every database its role can connect to, so the boundary is the role's own `CONNECT` privilege, checked by the server.

**TLS through a tunnel.** Through an SSH tunnel the server name sent and the certificate check use the tunnel's far end, never the local forward, in every verifying mode and in the cloud-host default (`tests/integration/tls-identity.test.ts`).

**Wire cancel.** The CancelRequest opens one more connection to the session's address, through the egress service.
It carries the session's process id and secret key, is TLS-encrypted with the session's own TLS options and server name whenever the session is, and is not sent when such a server refuses TLS or presents a certificate the session would not trust; without TLS it is plaintext, as the session is.
