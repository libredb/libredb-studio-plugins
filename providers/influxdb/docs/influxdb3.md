# InfluxDB 3 (SQL)

The `influxdb3` engine connects LibreDB Studio to InfluxDB 3 in SQL, over `/api/v3/query_sql`.
`@libredb/provider-influxdb` serves it beside the `influxdb` engine, which reads InfluxQL and whose document is `docs/influxdb.md`.

## Connection

The fields are `host`, `port`, `password`, `database` and `allowInsecureAuth`; the port defaults to 8181.
InfluxDB 3 has no user name: the manifest refuses `user`, and the token in `password` is sent as `Bearer <token>`.
A token holding a character outside printable ASCII is refused (`src/connection-options.ts`).
A connection reads one database for its whole session: `database` when it is set, else the only ordinary database the token lists (`src/run-database.ts`).
With `database` empty, a token that lists no database, or more than one, is refused with a sentence naming them, as is a token that may not list databases, as an InfluxDB 3 Enterprise database token may not.
`database` is 1 to 255 characters with no control character, and `_internal` is refused.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`require` encrypts without checking the certificate; every `verify-` mode checks it, against the tunnel's far end when an SSH tunnel carries the connection, unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
A token over no TLS to a host other than this machine (`localhost` or a loopback address) is refused before any socket opens, unless an SSH tunnel carries the connection or `allowInsecureAuth` is ticked (`src/plaintext.ts`).
A read-only seed connection with no token is refused, since a server started with `--without-auth` accepts any token or none.

The open reads the version from the body of `/ping`, never from a header (`src/versions.ts`), and refuses a server that reports InfluxDB 1.x or 2.x, which has no SQL endpoint (`src/sql-session.ts`).

## What it supports

A statement is sent in a JSON body with the session database, never in the URL, and answered as JSON lines.
Studio pages a statement by writing `LIMIT` and `OFFSET` into its text.
A result is cut at 10,000 rows or 250,000 cells, and one answer may hold at most 16 MiB.
The rows it shows may hold 4,194,304 values, and 1,000,000 rows, lists and objects among them; an answer past that is refused.
Two requests run at a time per engine in a process, with up to 64 waiting.
A running statement can be cancelled: the package drops its socket.

The tree has no container level and lists the session database's tables, each with `time`, its tags and its fields as columns, read from `system.influxdb_schema`; no `system` table is listed (`src/sql-objects.ts`).
Monitoring offers the overview: the version, the session database and its table count; sizes and timings read N/A (`src/monitoring.ts`).
There is no source view, maintenance or migration DDL.

## What it refuses

The connection is read-only whatever its read-only mode says: the manifest's `policy.writeReach` is `none`.
Before any request, the read policy (`src/sql-policy.ts`) reads the text under the DataFusion grammar the manifest states, and allows exactly one statement whose first keyword is `SELECT`, `WITH`, `VALUES`, `SHOW`, `EXPLAIN` or `DESCRIBE`.
It refuses a word only a writing statement uses anywhere outside quotes, a `$` or a character outside ASCII outside quotes, a string, quoted name or comment that never closes, and a text over 1 MiB.
A bound parameter is refused.
The policy runs on every text the package sends, its own catalog reads included.
The route table (`src/routes.ts`) reaches `/ping`, `/health`, the query route and the database listing, and no write, configure, token, cache, plugin or engine route.

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads (`run_read_query`) in SQL, with the agent's token sent as the bearer credential instead of the connection's own.
The boundary is the engine's: InfluxDB 3.12 Core's planner refuses every write and DDL statement on the query route, whatever the token.
So the open refuses any server that is not InfluxDB 3 Core 3.12, the line whose refusals were captured, and one that reports no version and build (`src/sql-agent-read.ts`).
In front of that, every agent text passes the read policy and a fence on the `system` schema, which admits only `system.influxdb_schema`, since the other system tables hold other queries' text, files and engine logs.
A name written as a string before a `.` is refused, since the fence reads names only.
A result past the row, cell or byte budget is refused, never cut.
The agent reading is health.

## Measured against a live server

The live checks are under `tests/live/` and none is part of the package's test run; each runs against `influxdb:3.12.0-core@sha256:624d69bca6bf6fb174aca5a974e1d96e5c5486994e6ae35bc9b4fe02b9520076`, the `influxdb3` service of `tests/fixtures/docker/compose.yml`.

- `tests/live/influxdb3-write-refusals.ts` sends 43 write, DDL, COPY, SET, PREPARE, transaction and multi-statement texts raw to the query route as the admin token, with no read policy in front, and stops unless each is refused and the server reads back unchanged; it records each answer under `tests/fixtures/influxdb/3.12.0-core/write-refusal/`, which `tests/integration/influxdb3-provider.test.ts` replays.
- `tests/live/influxdb3-agent-boundary.ts` checks the agent profile through the package's record: each write is refused with no request sent, and refused by the planner when sent raw; `system.queries` is refused and `system.influxdb_schema` read; the row, cell, byte and time budgets refuse; and on the `influxdb3-filelimit` service, the same image started with `--query-file-limit 1`, a read over more files than the limit is refused in the server's words.
- `tests/live/influxdb-evidence.ts` records the answers under `tests/fixtures/influxdb/3.12.0-core/`, which the package's tests replay.

The manifest's `compatibility` names InfluxDB 3 (SQL) 3.12.0.

## Security

On InfluxDB 3 the engine is the boundary: its SQL endpoint refused every one of the 43 statements `tests/live/influxdb3-write-refusals.ts` captured on 3.12.0 Core, behind `EXPLAIN` and `WITH` too (`tests/fixtures/influxdb/3.12.0-core/README.md`).
On InfluxDB 3 Core every token is an admin token (the capture `tests/fixtures/influxdb/3.12.0-core/write-refusal/token-permissions.json` lists one token, with the permission `*:*:*`), which reaches server-side code outside Studio, as the manifest's `allowInsecureAuth` hint says, so read-only is a property of what the package sends and nothing on the server keeps it.
`_internal` holds the server's token table, so the package never offers it and refuses a connection whose `database` is `_internal`.
The token travels in the one `authorization` header and nowhere else.
Every socket dials through the lookup of the socket egress service Studio hands each call, so Studio's egress policy decides which addresses the connection may reach; an open handed no service dials nothing (`src/egress.ts`).
