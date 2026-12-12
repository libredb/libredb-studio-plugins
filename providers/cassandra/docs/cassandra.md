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

## What it refuses

- Cancel, transactions, the end of a scope, maintenance and pool statistics are not offered.
- The editor's page is the driver's fetch size; an offset is refused, since CQL has none.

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
The estimate-plan mode is refused: CQL has no plan.

## Measured against a live server

No live test in this package measures a server.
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
