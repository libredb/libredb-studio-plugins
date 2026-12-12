# Databend

The `databend` engine connects LibreDB Studio to self-hosted Databend and to Databend Cloud.
`@libredb/provider-databend` serves it over Databend's HTTP query API, `/v1/query`, through the SDK's text transport; the MySQL-wire and Flight SQL handlers are not used.

## Connection

The fields are `host`, `port`, `user`, `password`, `database`, `warehouse` and `allowInsecureAuth`; the port defaults to 8000, the query node's HTTP handler port.
Databend Cloud answers on port 443 with a `verify-` TLS mode.
`user` is required, and is refused when it holds a colon, which Basic authentication cannot carry, a control character or a broken UTF-16 character (`src/connection-options.ts`); a password is refused for the same two character faults.
Every request signs in with Basic authentication, with an empty password when none is set.
`warehouse` must be 1 to 63 letters, digits, hyphens or underscores, and is sent as the `x-databend-warehouse` header on every request.
On an older Databend Cloud host that names the warehouse, `<tenant>--<warehouse>.gw.<region>.default.databend.com` (or `.databend.cn`), the warehouse it names is used in sentences only, never sent as a header (`src/cloud-host.ts`).
`database` is the current database for names a statement does not qualify; empty means `default`.
A field of the wrong type is refused by name, and no refusal repeats the value it refuses.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`require` encrypts without checking the certificate; every `verify-` mode checks it, against the tunnel's far end when an SSH tunnel carries the connection, unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
A client certificate and key must be given together.
A password over no TLS to a host other than this machine (`localhost` or a loopback address) is refused before any socket opens, unless an SSH tunnel carries the connection or `allowInsecureAuth` is ticked (`src/plaintext.ts`).

A pasted `databend://`, `databend+http://` or `databend+https://` DSN fills the form through the package's paste reader (`src/paste.ts`).
A Flight SQL or gRPC DSN, a `jdbc:databend://` URL, a `BENDSQL_DSN=` shell line, and token or key-pair sign-in are refused, each with a sentence saying what to paste instead.
`sslmode=require` and `sslmode=enable` in a DSN read as `verify-system`, as BendSQL reads them.

On open the package runs `SELECT version()`, then reads three cautions the manifest declares: a `database` that is not in the default catalog, a user created with `no_password`, and a password sent under `require`, which does not check the certificate.
The manifest warns when the user is `root` with no password.

## What it supports

A statement is sent as written, one per request; bound parameters are refused, since the HTTP API takes none from Studio.
Every statement runs in a client session of its own (`src/session.ts`), so `USE`, `SET`, `SET ROLE`, `BEGIN` and temporary tables do not carry over to the next statement.
After each statement a transaction left `Active` is rolled back and a session that still needs keep-alive is logged out, which drops its temporary tables.
A running statement can be cancelled; Studio sends a kill for it.
A result is cut at 250,000 cells or 16 MiB of answer text, and one answer may hold at most 16 MiB.
Two statements run at a time per engine in a process, with up to 64 waiting.
The plan view sends plain `EXPLAIN`, never `EXPLAIN ANALYZE`, which runs the statement (`src/plan.ts`).

The tree has two container levels, catalog and database, and lists tables, views, materialized views and dynamic tables, each with columns and a Source tab.
Migration DDL is written for tables and columns; a primary key, foreign key, index and column change are declined with a note to write them by hand.
Monitoring offers the overview, slow queries, active sessions, tables, indexes and storage; slow queries come from `system_history.query_history`, which needs Databend's history tables and a grant to read them.
The one maintenance operation is Kill Query, `KILL QUERY` on a session id from the Sessions panel; any other operation is refused before anything is sent.

## What it refuses

There is no read-only mode: the manifest's `policy.writeReach` is `open`, and the package sends the statement the editor holds.
Before any request, `src/sql-text.ts` refuses text that is not exactly one statement, since Databend drops the statements after a first INSERT or REPLACE without an error.
It also refuses text Databend's lexer would end somewhere Studio's reading does not: a quote or comment that never closes, a form feed, a tagged dollar quote such as `$a$`, a `$$` straight after a name, a stage token (`@name`) that takes in a backslash, quote or comment, and a `/*+` hint holding a `;` or a token that could run past its closing `*/`.

## Agent mode and MCP

The manifest marks the engine exposable to MCP, with the agent credential given as a user and password pair and not required.
The package has no agent statement check of its own, so the boundary is the agent user's grants on the server.
The agent readings are sessions, slow queries, table statistics, index statistics, storage and health.

## Measured against a live server

No live test in this package measures a server.
The recorded captures under `tests/fixtures/databend/local-2026-10-08-v1.2.951-nightly/` were taken on `datafuselabs/databend:v1.2.951-nightly@sha256:f63585cae3e096d62580ad51d92abd2f64b57b196af3b51cb01ecae381ec874b`, the server of `tests/fixtures/docker/compose.yml`, and `tests/integration/databend-provider.test.ts` replays every captured exchange Studio's flow asks for.
The captures under `tests/fixtures/databend/cloud-2026-10-08-v1.2.951-nightly/` were taken on a Databend Cloud tenant over HTTPS on 443 and are kept as a record; no test replays them.
The tool that took the captures is no longer in the repository, so they cannot be refreshed yet (`tests/fixtures/databend/README.md`).
The manifest's `compatibility` names Databend 1.2.951-nightly.

## Security

The password travels only in the Basic `authorization` header, and an error sentence never repeats it or `user:password`.
Once Databend refuses a sign-in, the process sends that password to that server again only after 15 minutes or once the credential changes, since five failures in 15 minutes lock a user under a password policy (`src/auth-latch.ts`).
After a refused sign-in no kill, ROLLBACK or logout follows, since each would carry the refused credential again.
A `next_uri` link is followed only when it is exactly the page or final path of the statement Studio sent, rebuilt from Studio's own query id, so an absolute URL, even one on the same origin, is refused (`src/routes.ts`).
Every socket dials through the lookup of the socket egress service Studio hands each call, so Studio's egress policy decides which addresses the connection may reach; an open handed no service dials nothing (`src/egress.ts`).
The manifest marks metadata reads as changing state: on Databend Cloud any statement, opening the connection included, resumes a suspended warehouse, which is billed while it runs.
