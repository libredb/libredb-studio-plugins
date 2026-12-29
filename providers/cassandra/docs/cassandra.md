# Apache Cassandra

`@libredb/provider-cassandra` connects LibreDB Studio to an Apache Cassandra cluster over the native protocol, through `cassandra-driver` 4.10.0 with the patch in `patches/cassandra-driver@4.10.0.patch`, which the build checks is applied.
The editor runs CQL.

## Connection

The connection fields are `host`, `port` (default 9042), `user`, `password`, `database` (shown as "Keyspace Name") and `localDataCenter`.
`localDataCenter` is the manifest's own declared field, a public value; it is required because the driver refuses to connect without it, and a missing one is refused with a sentence that says a stock single-node install reports `datacenter1` (`src/connection.ts`).
A missing host is refused too.
The keyspace is optional: a connection without one still runs every fully qualified statement, but the overview and health panels and the flat schema listing then refuse, saying the connection pins no keyspace.
A keyspace that does not exist fails the connect.
There is no connection string.

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` dials in plaintext, `require` encrypts without checking the certificate, and the verifying modes check the chain, with the form's CA, client certificate and key passed to the driver (`src/driver-transport.ts`).
The package's own comment records that this TLS mapping was not exercised against a TLS cluster.
An SSH tunnel is not offered: the tunnel forwards one address, and the driver reaches every other node of the ring at the address that node advertises.

## What it supports

- The object tree has one container level, the keyspace, and the kinds table, materialized view, index, type, function, aggregate and trigger (attached to its table); each kind but trigger has a Source tab in CQL.
- A table takes row writes.
- Monitoring panels: overview, performance and active sessions.
  Slow queries, tables, indexes and storage are not offered.
  The performance and active sessions panels read `system_views`, and on a server without it they refuse, naming the table.
- Migration DDL writes add and drop column, create and drop index and drop table.
  It declines `CREATE TABLE` (a schema diff records no partition key or clustering roles), a column type change, and adding or dropping a foreign key, each with a comment.
- The agent readings are sessions and health.

## How the rows of a result are read

The server answers a result in pages and keeps nothing for it between two of them: the page state it answers says where the next page begins.
So the rows of an editor's statement are asked for page by page as Studio reads them (`src/pages.ts`), and a result that is not read on costs nothing.
A bounded page of Studio's is the driver's fetch size, and an unbounded one is read to its end, 5000 rows at a time.

- A response says its length before its content, and of one longer than 4 MiB only the head is read: its columns, its page state and the number of its rows.
  The same page is then asked for again with as many rows as take about 2 MiB, so the server reads those rows more than once.
- Once the rows take 1 MiB or more on average, the next ones are read one at a time, each after Studio was told that it comes.
- The server reads the table of an aggregate in pages of as many rows as it is asked for, so small pages would take it many times longer.
  An answer of one row is therefore asked for again as it was, and so is a page of a statement with `GROUP BY` where it takes up to 32 MiB.
  Groups that take more come in pages of about 16 MiB.
  Studio is told of each of these pages before it is read.
- A statement is asked for twice only where its first word is `SELECT`, `LIST`, `DESCRIBE` or `DESC` (`src/reading.ts`).
  Any other has run by the time its answer comes, as a conditional write that answers rows has, so it is sent once and its answer is read whole, up to 32 MiB.
- A page waits as the bytes the server sent, and its rows are read 256 KiB at a time as Studio takes them, or one larger row.
- A row with more than 250,000 items in its lists, sets, maps, tuples, vectors and user-defined types shows each of them as its JSON text, and the result names their columns in a warning.
  The items are counted in the bytes, where each collection says how many it has, so they are counted in every row, however few bytes it takes.
  `NaN` and `Infinity` stand in such a text in quotes, as the words a cell of their own shows.
- The row count is stated with a result that ends within its first page, and at the end of the reading with any other that was read to its end.
- A table name without a keyspace is resolved for each page anew, so a `USE` run between two pages moves the rest of the result.

The driver's part is a patch of cassandra-driver 4.10.0 (`patches/cassandra-driver@4.10.0.patch`): the query option `maxRowsLength`, past which only the head of a rows result is read and its rows are dropped as they come, the rows of any other result of such a query as the bytes that came (`sentRows`), which `src/sent-rows.ts` reads, and `info.responseLength`, the length of each response.
The protocol has no cancellation, so a page on its way is not stopped, and a statement behind it on the same connection waits for the rest of it.

## What it refuses

- Cancel, transactions, the end of a scope, maintenance and pool statistics are not offered.
- An offset is refused, since CQL has none.
- One row of more than 32 MiB, and an answer of more than that which the server gives only whole, as it does for `LIST`: the refusal names the size.
  It is the size on the wire.
- A row whose collections, shown as text, take more than 32 MiB.
- The answer of more than 32 MiB to a statement that does not only read, and one that goes on after its first page: the refusal says that the statement ran.
- A result whose columns change while it is read, as they do where its table is altered.
- An answer of more than 32 MiB to one of the package's own reads, for the object tree or a panel.

### Agent mode and MCP

CQL has no read-only session or transaction, so the agent's boundary is the connection's role.
The package checks the role when a connection that sends statements opens and again before every agent statement, on that statement's own session (`src/agent-boundary.ts`):

1. `system.local.release_version` must read `5.0.<n>`, and `system.versions` must be absent; ScyllaDB answers both differently and is refused.
2. A connection bound to one of Cassandra's own keyspaces is refused.
3. `LIST ROLES OF '<role>'` must show no superuser, at any depth of granted roles.
4. `LIST ALL PERMISSIONS OF '<role>'` must show only SELECT on the bound keyspace or its tables; any other permission or resource is refused as too broad, and no SELECT there as too narrow.
   A server whose authorizer refuses the listing is refused as not enforcing grants.
5. No column of the bound keyspace may be masked with a function outside the `system` keyspace, since the server runs the mask's function for a role with no EXECUTE on it.
6. The role is asked to `DROP TABLE IF EXISTS` a table with a fresh random name; the server must refuse it as Unauthorized.

A listing the server answers in more than one page is refused rather than read in part.
Before anything is sent, the statement must be one `SELECT` of one table of the bound keyspace or of `system_schema`; a second statement, a comment holding a carriage return followed by more text, and an unterminated string or comment are refused.
The statement runs at consistency `LOCAL_ONE` with the budget's time as the driver's read timeout; a result past the row or byte budget, or one the server says has another page, is refused, never cut.
An answer longer than eight times the byte budget and 1 MiB, or than 32 MiB, is refused without its rows being read.
The estimate-plan mode is refused: CQL has no plan.

## Measured against a live server

`tests/live/cassandra-large-result-live.ts` starts `cassandra:5.0.9` in Docker and runs under Bun and under Node with an old space of 128 MiB: 500 rows of 315 KB are read until the page is full, 20,000 small rows to their end, rows of 4 MB one by one, rows of 300,000 maps as their text beside a row of values, ten large answers at once with the tree beside them, a conditional write answers a row of 9 MB, `count(*)` reads a whole table, the largest text of a table and of its groups is read, one value of every type is the same in a small and in a large result, and a second statement behind a `SELECT`, `LIST`, `DESCRIBE` or `DESC` is refused by the server's parser.
The agent boundary was measured against live servers and the answers are recorded under `tests/fixtures/cassandra/5.0.9/agent-boundary/`, with the CQL each capture sent beside it.
`run.sh` there re-records them against `cassandra:5.0.9@sha256:ae4cc2e4b62a5b2a2dd1645ba827cb50c589cc7531bcffe8b8b60ac3b1adc79d`, in three configurations (PasswordAuthenticator with CassandraAuthorizer, with AllowAllAuthorizer, and the stock image), and `scylladb/scylla:2026.2.4@sha256:b824cac83843095351dab61425effcb49cf567682c650f366043a6431f9a798d`.
`tests/unit/agent-boundary.test.ts` runs the check over the answers those captures record.
`tests/integration/cassandra-provider.test.ts` replays driver result sets captured from Apache Cassandra 5.0.9 through the real session and driver adapter.
The manifest's `compatibility` lists Apache Cassandra 5.0.9 and ScyllaDB 2026.2.4 and 2025.1.14; on ScyllaDB the version shown is the Cassandra 3.0.8 number `system.local` publishes.

## Security

- A role can always change its own password, which no grant stops (`tests/fixtures/cassandra/5.0.9/agent-boundary/02-writes-and-code-as-agent-ro.txt`), so the agent path sends nothing but one `SELECT`.
- After a `REVOKE`, the server keeps enforcing the revoked permission from its permission cache for up to `permissions_validity`, while the listing the check reads shows the revoke at once (`tests/fixtures/cassandra/5.0.9/agent-boundary/05-permission-cache-window.txt`).
  Use a fresh role rather than a revoke to narrow an agent role.
- A connection bound to `system_auth` is refused, because a role holding only SELECT there would pass every other check and read every role's password hash.
- `LIST ROLES` is never sent bare, since it lists other roles to a role holding DESCRIBE on them.
