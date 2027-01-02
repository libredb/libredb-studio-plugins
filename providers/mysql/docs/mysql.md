# MySQL

`@libredb/provider-mysql` connects LibreDB Studio to MySQL and to servers that speak its wire protocol, through the `mysql2` driver.
The manifest's `compatibility` lists each product it was probed against, with what differs there: MySQL 26.7.0, MariaDB 12.3.2, Percona Server for MySQL, TiDB, StarRocks, Apache Doris, Vitess, OceanBase, SingleStore, Dolt 2.9.1 and GreatSQL 8.4.4-5.

## Connection fields

The manifest's fields are `host`, `port`, `user`, `password`, `database` and `connectionString`, with port 3306 by default.

- `connectionString`: a `mysql://` URL, handed to `mysql2` as its `uri`, so Host is not required beside it.
  The URL's path is the database where the Database field is empty, and a database typed there is opened instead of it.
- `host`: required when there is no connection string.
- `database`: optional; where neither the field nor a connection string names one, the session opens with no database selected.
  A console statement then names its database, as in `shop.orders`; a short name is refused by the server with `No database selected` as long as the connection that runs it has selected none.
  A `USE` typed in the console stays on the pooled connection that ran it, so a later short name runs in that database or is refused, depending on which connection it gets: write names in full.
  A completion in Studio's editor writes the database in front of a table outside the connection's own database, as in `crm.orders`, and in front of every table where the connection names none, until a `USE` typed in the console selects one.
  The object tree lists every database the account can read, except the server's own, with a database named or not; where none is named, monitoring covers all of them, as "What it supports" says.
  Studio can fill `database` from the server's own list of databases, the ones the object tree shows.
- A field of the wrong type is refused by name.

Dates and times are read as the text the server sends, and a session's time zone is UTC unless a connection string names its own `timezone`.
A pasted `mysql://` URL fills the form through the package's paste reader (`src/paste.ts`), which reads its TLS parameter as below.

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full` (`src/connection.ts`):

| Mode | Encrypted | Certificate verified | Server name checked |
|---|---|---|---|
| `disable` | No | No | No |
| `require` | Yes | No | No |
| `verify-ca` | Yes | Yes | No |
| `verify-system`, `verify-full` | Yes | Yes | Yes |

Where the connection states no TLS mode, a host whose name holds `supabase`, `render`, `neon`, `planetscale`, `aws`, `azure`, `gcp` or `cloud` is encrypted without verification, and any other host is not encrypted.
These TLS options are built for a connection on its own fields only.
With a connection string, the string's own `ssl` parameter, the one `mysql2` reads, is the only TLS setting, the cloud-host default does not apply, and a URL with no `ssl` parameter connects without TLS (`mysqlPoolConfig` in `src/connection.ts`); a panel TLS mode other than `disable` beside a connection string is refused.
An SSH tunnel is offered.

## What it supports

- The console runs statements with bound parameters and in read-only mode, and offers cancel and transactions (`calls.console`).
- The object tree covers one container level and eight kinds: table, view, stored procedure, function, trigger, event, package and sequence, each with its source.
- Maintenance: Analyze, Optimize and Check, and kill of a connection (`KILL <id>`).
  Analyze, Optimize and Check run on the database the request names, else on the connection's own.
  Where the pooled connection has another one selected, as after a `USE` typed in the console, or none, the statement writes the database in front of the table.
- The seven monitoring panels; the ones that read by database read the one the connection names.
  On a connection that names none they cover every database the object tree lists: sizes and counts over all of them, one storage row for each that holds a table or a view, the 100 largest tables, and the first 200 indexes by database, table and index.
  The slow queries and sessions that have no database selected are shown as well.
  The health check, which Studio repeats while the connection is open, adds up no sizes there and answers `N/A`, because on a server with many databases that sum can take seconds.
  TiDB 8.5.8 answers these reads over every database as MySQL does, but its slow query list is empty and its indexes have no size, with a database named or not.
  Vitess 24.0.4 answers them over its one unsharded keyspace, but where it has several unsharded ones it shows 0 tables, 0 indexes and a size of 0 although the tables are there, so name the keyspace.
  Dolt 2.9.1 answers them over every database as well, but it has no `performance_schema`, so its slow-query panel is refused with a database named or not.
  GreatSQL 8.4.4-5 answers them as MySQL does.
  Percona Server for MySQL, StarRocks, Apache Doris, OceanBase and SingleStore were not tried with an empty Database.
  An account without a grant on `performance_schema` gets the server's refusal in the slow-query panel, with a database named or not.
- The sessions panel names who a running statement says sent it, where a comment of the sending tool says so: an application or an agent, a page, a job or a tool, and what else the comment says.
  An empty value of the comment is left out, and one longer than 128 characters is cut.
  Values in single quotes are decoded where they hold percent signs, and a plus sign is a blank in a comment that encodes a sign so.
  It is read from a block comment in front of the statement or at its end, such as `/* ApplicationName=Warehouse Desk */`, `/*application='shop',route='%2Forders'*/` or `/*application:shop,controller:orders*/`, and the statement is shown without it (`readStatementSender` in `@libredb/provider-sdk/sql`).
  A comment that names nobody, a hint, a version comment (`/*! ... */`), a comment behind `--` or `#`, one between two words, two comments that each name a sender, and a comment of more than 4,096 characters or 32 pairs name none, and the statement is then shown with them.
  The statement says this of itself, and nothing checks it.
  A statement that was copied with its comment names its first sender, and one that was prepared once keeps the comment it was prepared with.
  On MariaDB a session that runs a procedure shows the statement of the procedure's body, so a comment there names the procedure's author.
  Only a session whose command is `Query` or `Execute` names a sender, and none of the user `system user`: a replica's applier and an event run a statement that somebody else sent or wrote.
- A session without a sender means that its statement names nobody, that the server kept only the statement's beginning, or that the statement was not read to its end: it holds more than 64 block comments, or a string that ends in a backslash in a session with `NO_BACKSLASH_ESCAPES`.
  MySQL 8.4 and MariaDB 11.8 keep the first 65,535 bytes.
  The package reads a statement of up to 65,535 characters whole where it ends in a comment, and the first 4,096 characters of any other, so the comment at the end of a longer one is not read.
- A session whose command is `Execute`, which runs a prepared statement, counts as active.
  The panel's own statement is one of them, so an idle server shows one active session.
- A result is read from the server as Studio asks for its rows (`src/reading.ts`), so a large one takes no more memory than the page that shows it.
  One that ends within 256 KiB and 10,000 rows is answered whole; of a larger one the server keeps the rows nobody has asked for yet, and the documents of the few that wait here do so as the server sent them, unread.
  Each value counts eight bytes beside its own, so rows of many empty values are held to the same bound.
  The statement is read to its end even where its page is full early, and those rows are dropped, since a statement may still write after its last row: the page of such a one is answered once the statement has ended, and Cancel ends it sooner.
  Of a `CALL`, or a text of several statements, the results after the first are kept only while they are as small together, and past that they are counted.
  How many results a statement answers is not bounded: `mysql2` keeps the columns of each until the statement ends, so a procedure that answers hundreds of thousands of empty results takes memory for all of them.
- Where the `JSON` documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns.
  Parsed, they could take many times the size of that text.
- Of a row of 1 MiB and more the package says how large it is before it reads it, and one that nobody will see is passed over (`src/packets.ts`).
  A row of 16 MiB and more comes in several packets, and what is said of it is the size of the first.
  Its bytes have memory of their own, which is given back once the row is read: until then a text stands there twice, and a binary value stays where it came.
  With `compress=true` in the connection string, the rows come in frames of up to 16 MiB once `mysql2` has inflated them, so what is in one of them is in memory before the package can decide on it.
  They are inflated one after another, and none while the result waits: the frames that came by then stay compressed, and the others stay in the server.
- A connection on which one statement read more than 4 MiB is closed after it, or after a later statement where a transaction is open on it or the server does not say whether one is: the kernel keeps a receive buffer of up to 32 MiB for such a connection, which counts as Studio's memory.
  What a `SET` or a temporary table left in that session ends with it, as it does where the pool closes an idle connection.
- The time the server gives a client that reads nothing, its `net_write_timeout`, is read once, as Studio opens the connection.
  Where it is shorter than 30 seconds past the connection's statement timeout then, each connection of the editor's pool sets that number for its own session.
  A server that does not say how long it waits is told nothing, and one that refuses the number runs its statements all the same; either may end a connection whose rows wait longer than it allows.
  The number is sent as a plain one, since ProxySQL keeps a session on one hostgroup after a `SET` it cannot parse.
- Cancel sends `KILL QUERY` for the running statement's thread from another connection of the pool.
- A transaction left open is rolled back five minutes after its BEGIN.
- The manifest's `discovery` recognises the `mysql`, `mariadb`, `percona` and `percona/percona-server` container images, and any container with `MYSQL_ROOT_PASSWORD`.
  A discovered MySQL or Percona connects with TLS `require`; MariaDB and MySQL-compatible state no TLS mode and connect without TLS.
  Under `require`, servers without TLS 1.2 are refused: MySQL 5.6 offers no TLS (`HANDSHAKE_NO_SSL_SUPPORT`), and MySQL community builds before 5.7.28 (measured on 5.7.27) offer only TLS 1.0 and 1.1 (`ERR_SSL_UNSUPPORTED_PROTOCOL`).
  Measured on 5.7.28 and 5.7.44, MySQL 5.7.28 and later offer TLS 1.2 and sign in under `require`.
  To connect to a refused server, add it by hand with New connection and SSL / TLS `disable`.

## What it refuses

- A row larger than 64 MiB in the editor, once a page asks for it: none can show it, and the refusal says how to read a part of it.
  Its statement runs to its end first, and where that fails, its failure is the answer.
- A connection string beside an SSH tunnel, before any socket opens: the driver would dial the address the string names, past the tunnel.
- A connection string that asks for TLS through `ssl-mode`, `sslmode` or `useSSL`, which `mysql2` does not read, so the connection would open in plaintext (`src/connection-string-tls.ts`).
- A connection string beside a panel TLS mode other than `disable`: connect on Host and Port to use the mode, or choose `disable` and set TLS with the string's `ssl` parameter.
- `verify-system` or `verify-full` against a host given as an IP address, since the driver cannot check a name there; use the host name the certificate carries, or `verify-ca`.
- An open handed no egress service, before anything is dialled.
- Analyze, Optimize and Check, on one table as well, where neither the request nor the connection names a database, before any statement is sent; kill of a connection needs none.
- A read-only statement on a session not opened under the agent read-only profile.
- Under the agent profile: a server that names itself TiDB, Vitess or OceanBase in its version string, or Apache Doris, Percona Server, Dolt or SingleStoreDB in its version comment, a server that answers `dolt_version()`, since Dolt's configuration can change that comment, a server that answers no version, one that answers no version comment and does not name MariaDB in its version, and a principal holding more than `USAGE`, `SELECT` and `SHOW VIEW`.
  GreatSQL names itself in its version comment too and is admitted, since every check of `tests/live/mysql-agent-profile.ts` passes on 8.4.4-5.
- An agent's statement that begins with another word than `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE`, `DESC`, `EXPLAIN` or `ANALYZE`, or a bracket around a query, before anything is sent.
  MariaDB's `BEGIN NOT ATOMIC`, `EXECUTE IMMEDIATE` and `SET STATEMENT`, which carry another statement, are among them.
  Comments and white space may stand before that word, but no conditional comment (`/*!` or `/*M!`).
- An agent's statement that answers more than one result.
- An agent's statement past its budgets, and one with a row of 1 MiB and more that is over the byte budget by itself before that row is read.

## Measured against a live server

Seven live checks run against real servers.
`mysql-large-result-live.ts` and `mysql-session-sender-live.ts` start their own containers; the other five take servers the caller names by URL (`LIBREDB_LIVE_MYSQL_ROOT_URLS` or `LIBREDB_LIVE_MYSQL_URLS`) and pin no image and no version.
Of those five, all but `mysql-empty-database.ts` are written for the `mysql` and `mariadb` services of `tests/fixtures/docker/compose.yml`, which mount the seed scripts of `tests/fixtures/docker/mysql-init/` and `tests/fixtures/docker/mariadb-init/`:

- `tests/live/mysql-agent-profile.ts`: a `root` session under the agent profile is refused, every catalog composition runs as the least-privilege account, the escapes are refused, by the package where they do not begin with a word that reads and by the server for the rest, the server refuses the same account a `DROP` and an `INSERT` on a plain connection too, the data reads back unchanged, a `flags=MULTI_STATEMENTS` connection string still gets one statement per call, a statement that does not begin with a word that reads is not sent, the deadline holds against the statement's own override, and a statement with its own large `LIMIT` is refused at the row budget and one row of 45 MB at the byte budget.
- `tests/live/mysql-column-defaults.ts`: each reported column default matches its expected value and is accepted back after `DEFAULT` by the same server.
- `tests/live/mysql-column-type.ts`: the declared type the package reports builds DDL the server accepts, while the bare type family is refused.
- `tests/live/mysql-object-vocabulary.ts`: every `TABLE_TYPE` and `ROUTINE_TYPE` the server reports has a rule in the package.
- `tests/live/mysql-empty-database.ts`: on a server with nothing of its own, a connection that names no database answers its table count over every database and one storage row for each, and lists a slow statement run without one where `performance_schema` is on, and after a `USE` Optimize still reports on the database it was asked for, or is refused where none was named.
- `tests/live/mysql-large-result-live.ts`, on `mysql:8.4` and then `mariadb:11.8`: a page of a million rows is read under Node with an old space of 96 MiB, a statement that writes after its last row has written once ten of its rows were read, a cancel ends one whose rows wait or are read to nobody, a failure after half a million rows is the statement's own, a transaction's state comes with the close, a second result is counted, results that end about where the driver is first made to wait are whole, of twenty values of 30 MiB one is read, a value of 100 MiB is refused by name where a page asks for it and passed over behind one, a compressed connection reads its pages of large results and large values, and takes no more memory while one of them waits, rows that wait three times the server's own `net_write_timeout` are read on, and the session answers its next statements after each.
- `tests/live/mysql-session-sender-live.ts`, on `mysql:8.4` and then `mariadb:11.8`: a statement another client runs with the comment of a sending tool, in front, at the end, behind 60,000 characters and prepared, is listed as active, without the comment and with its sender, and an idle session, a statement without such a comment and one of 70,000 characters with the comment at its end name none.

## Security notes

**Agent statements.** A statement is sent only where its first word reads.
Behind that the boundary has two layers in the database.
The principal is read with `SHOW GRANTS` before the first statement and must hold only `USAGE`, `SELECT` (table or column) and `SHOW VIEW`, with no `WITH GRANT OPTION` and no `PROXY`; a line the check cannot read is refused.
Each statement then runs inside `START TRANSACTION READ ONLY`, which refuses DML, `SELECT ... FOR UPDATE` and temporary tables; DDL, GRANT and `SET GLOBAL` commit implicitly and end that transaction, which is why the principal is the first layer.
The read-only pool is built with `multipleStatements: false`, and a connection string's `multipleStatements` and `flags` parameters are removed for it.
The row budget is held by `sql_select_limit` and by counting rows as they stream; the deadline by `max_execution_time` (MySQL) or `max_statement_time` (MariaDB) and by a timer of the package's own that sends `KILL QUERY` from another connection, since a statement can override the session variable.
Its rows are held as the server sent them until the statement ended, and their values are made then.
The connection is closed after each statement, whatever the server still sends on it, and never returned to the pool.
What an admitted SELECT may read is bounded only by the principal's grants.

**Agent sessions on Dolt.** They are refused by name, because the boundary above is not the one Dolt 2.9.1 has: `SHOW GRANTS` answers only an account with `SELECT` on `mysql`, `SELECT ... FOR UPDATE` runs inside a read-only transaction, and `EXPLAIN FORMAT=JSON` does not parse.

**A write in the editor.** The package states no read-only mode of its own, so Studio refuses a connection that asks for one, on every product; the account's grants are what refuses a write.
A `SELECT`-only account was refused `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE`, `DROP TABLE` and `CALL` by both Dolt 2.9.1 and GreatSQL 8.4.4-5.
`SELECT ... FOR UPDATE` and `ANALYZE TABLE` ran for it on Dolt, and GreatSQL refused both.

**TLS through a tunnel.** In `verify-system` and `verify-full` the server name checked is the host the tunnel forwards to, never the tunnel's local end; `verify-ca` checks the chain only (`tests/integration/tls-identity.test.ts`).
