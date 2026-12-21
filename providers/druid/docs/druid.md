# Apache Druid

The `druid` engine connects LibreDB Studio to an Apache Druid cluster over its SQL endpoint, `/druid/v2/sql`, on the Router or the Broker.
`@libredb/provider-druid` serves it with no runtime dependency: every request is one JSON POST through the SDK's text transport; Avatica JDBC is not used.

## Connection

The fields are `host`, `port`, `user` and `password`; the port defaults to 8888, the Router's.
The host is required, and a field of the wrong type is refused by name (`src/connection.ts`).
Druid takes no database and no connection string: it reports one catalog, `druid`.
The user and password are optional; a default install loads no security extension, and a user is for the `druid-basic-security` extension.

TLS is on in every mode but `disable`.
Over HTTPS the server's certificate is verified against the runtime's trust store and checked against the connection's host or, through an SSH tunnel, against the far end the tunnel forwards to, never the local forward (`src/http-transport.ts`, `tests/unit/tls.test.ts`).
Every mode but `disable` verifies the same way, `require` included, and a CA certificate or client certificate set under SSL / TLS is not read (`resolveConnection` in `src/connection.ts`).
No redirect is followed, no proxy variable is read, and an answer is counted as it streams and refused past 256 MiB.

## What it supports

A statement is sent with positional `?` parameters bound.
Druid has no transaction, no cancel the console can reach and no maintenance operation SQL can reach, so the manifest offers none of them.
A page is written as `LIMIT n OFFSET m`; a statement that already ends in `OFFSET n` is left unpaged, since Druid refuses `OFFSET ... LIMIT`.
Results are read in Druid's positional array form, so a duplicated column name keeps both values, and a 64-bit integer keeps every digit.
A result served while some segments were unavailable carries a warning that it is incomplete.
A plan is Druid's `EXPLAIN PLAN FOR`, which never runs the statement.

The tree has one container level, the schema, read from `INFORMATION_SCHEMA.SCHEMATA`, and lists datasources, loaded lookups and system tables; there are no views, routines or triggers to list, and no Source tab.
Table DDL is refused: Druid SQL has no `ALTER TABLE`, and a datasource is rewritten with `REPLACE INTO` through an MSQ task.
Monitoring offers the overview, active sessions, tables and storage, read from `sys.servers`, `sys.segments` and `sys.tasks`; performance, slow queries and indexes are not offered.

## What it refuses

In the editor no statement is special-cased: it goes to the server as written, and Druid's SQL endpoint itself refuses `UPDATE`, `DELETE` and `CREATE`, and answers that `INSERT` and `REPLACE` need the MSQ task engine (`src/provider.ts`).
A failure is classified by the category Druid reports, never by the HTTP status, which misclassifies in both directions.

## Agent mode and MCP

The manifest grants agent execution, with the agent credential given as a user and password pair.
MCP statement reads stay closed: the manifest's reason is that a `LOOKUP` of a literal key is kept out by the statement fence alone.

The boundary is the engine, not the user.
Every agent request is sent with the request context set to the native engine, its own query id and its own timeout, written by the package and never by the caller.
When a session that will send agent statements opens, and again before every agent statement, the package sends an `INSERT` into a datasource with a fresh random name and admits the server only when it answers the native engine's exact refusal (`src/agent-boundary.ts`).
A server that runs the `INSERT`, or answers anything else, is refused.

Before an agent statement is sent, two layers check it:

- the text must be one statement that begins with `SELECT` or `WITH`, so no `SET` can select another engine; it may not name the `sys`, `lookup` or `view` schema, call `LOOKUP`, spell a quoted name with Unicode escapes (`U&"..."`), hold a `$$` run, hold a carriage return inside a line comment with text after it, or end inside a comment, string or quoted name;
- the planner's answer to `EXPLAIN PLAN FOR` the statement, sent as the same user, must read only datasources, or only `INFORMATION_SCHEMA`, with no lookup anywhere in the plan.

The agent's budgets refuse rather than truncate: an answer past the byte cap is not read further and its query is cancelled, and a result past the row or byte budget is refused.
Past the deadline the client stops waiting and cancels the statement's query id.
The agent readings are sessions, table statistics, storage and health.

## Measured against a live server

No live test in this package measures a server; what was measured is held in recorded captures.
The recorded captures under `tests/fixtures/druid/37.0.0/agent-boundary/` were taken on a cluster of `apache/druid@sha256:0116fb802786649fc3635d6d4ab5be4da8abee3edafbe95c7f358a564d4c82e8` (Druid 37.0.0) described by that directory's `cluster.yml`, unsecured (captures 00 to 03) and under `druid-basic-security` (captures 04 to 08), and `probe.mjs` there sends their requests.
They hold the boundary above: under the native engine every `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, `MERGE` and DDL statement and every read of `EXTERN` is refused for every user, the administrator included, while the same `INSERT` through the MSQ task endpoint, which the package never calls, writes.
The manifest's `compatibility` names Apache Druid 37.0.0.

## Security

Every socket is resolved through the egress service Studio hands each open, so Studio's rule on which addresses may be dialled applies to every request, and an open handed no egress service dials nothing (`egressLookup` in `src/connection.ts`).
Studio's egress rule is described in https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md.
Through an SSH tunnel a verifying connection checks the certificate against the host the tunnel forwards to.
No least-privilege Druid user can be proven: a user reads its own permissions only with CONFIG READ, which also shows it every user's credential hash (capture 05), so the agent boundary rests on the engine and not on the user.
