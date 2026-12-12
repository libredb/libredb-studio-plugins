# InfluxDB (InfluxQL)

The `influxdb` engine connects LibreDB Studio to InfluxDB 1.x and 2.x, and to InfluxDB 3, in InfluxQL over the v1 `/query` API.
`@libredb/provider-influxdb` serves it beside the `influxdb3` engine, whose document is `docs/influxdb3.md`.

## Connection

The fields are `host`, `port`, `user`, `password`, `database` and `allowInsecureAuth`; the port defaults to 8086.
With a user and a password the credential is sent as Basic authentication, which 1.x reads as a user's password; with a password alone it is sent as `Token <password>`, which 2.x and InfluxDB 3 read as an API token (`src/connection-options.ts`).
A user without a password is refused, as is a user holding a colon, and a user or password holding a character outside printable ASCII.
`database` is the default database of a run, not a filter: 1 to 255 characters with no control character.
When a statement names no database and `database` is empty, the run reads the only ordinary database the credential lists, and is refused with a sentence when there is none or more than one (`src/run-database.ts`).

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`require` encrypts without checking the certificate; every `verify-` mode checks it, against the tunnel's far end when an SSH tunnel carries the connection, unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
A password or token over no TLS to a host other than this machine (`localhost` or a loopback address) is refused before any socket opens, unless an SSH tunnel carries the connection or `allowInsecureAuth` is ticked (`src/plaintext.ts`).
A read-only seed connection with no password or token is refused, since the server may accept any credential or none.

The server's version is read from the body of `/ping`, or of `/health` on 1.x and 2.x, never from a header (`src/versions.ts`).

## What it supports

A statement is sent as one form POST to `/query`, never in the URL, with the run's database as `db`.
A result is cut at 10,000 rows or 250,000 cells, and one answer may hold at most 16 MiB.
Two requests run at a time per engine in a process, with up to 64 waiting.
A running statement can be cancelled: the package drops its socket and never sends `KILL QUERY`.

The tree has one container level, the database, and lists measurements, each with `time`, its tag keys and its field keys as columns.
A tree click writes a time-windowed, newest-first preview with a per-series `LIMIT` (`src/influxql-generators.ts`).
Monitoring offers the overview: the version and the count of measurements across the listed databases; sizes and timings read N/A, since no route reports them (`src/monitoring.ts`).
There is no source view, maintenance or migration DDL.

## What it refuses

The connection is read-only whatever its read-only mode says: the manifest's `policy.writeReach` is `none`.
Before any request, the read policy (`src/policy.ts`) reads the text with a lexer that reads InfluxQL as the influxql v1.4.1 scanner does (`src/lexer.ts`), and allows it only when it is exactly one statement whose first keyword is `SELECT`, `SHOW` or `EXPLAIN`, with no `INTO` at any depth.
`EXPLAIN` runs only before `SELECT` or `SHOW`, and a word only a writing statement uses is refused wherever it stands outside quotes.
Flux text, a bound parameter, a text over 65,536 bytes and a text the lexer cannot read are refused: an unclosed string, quoted name, regex or comment, an escape InfluxQL does not have, a control character, or a character outside ASCII outside quotes.
The policy runs on every text the package sends, its own catalog reads and tree previews included.
An answer holding results for more than one statement is an error, and nothing of it is shown.
On every server but 1.x, the `_internal` database is left out of the tree and refused, whether the statement names it or `database` holds it.

## Agent mode and MCP

The manifest grants agent execution in InfluxQL, with the agent credential given as a user and password pair.
The boundary is the principal, proved read-only from the server's answers at the open and again before every agent statement (`src/influxql-agent-read.ts`):

- the server must be 1.x or 2.x; InfluxDB 3 and a server that names no version are refused;
- on 1.x the user must be refused `SHOW USERS` as needing the admin privilege, so an admin and a server with authentication off are refused;
- on 2.x the token must list neither `_monitoring` nor `_tasks`, which only the operator token lists;
- every database the principal lists is sent a no-op `DELETE` that must be refused, so a principal that can write anywhere, where `SELECT ... INTO` would land, is refused, and a principal listing more than 32 databases is refused;
- the connection's own database must be one the principal lists.

The agent's statement reader (`src/agent-statement.ts`) adds to the read policy: no comment and no carriage return, `SHOW` only of databases, retention policies, measurements, series, tag keys, tag values, field keys and their cardinality, with no `ON` clause, and `EXPLAIN` only of a `SELECT`.
A result past the row, cell or byte budget is refused, never cut.
MCP may list database, measurement and column names; no MCP statement tool reads InfluxQL.
The agent reading is health.

## Measured against a live server

The live checks are under `tests/live/` and none is part of the package's test run.
`tests/live/influxdb-evidence.ts` sends the plan of `tests/live/influxdb-evidence-plan.ts` to the servers of `tests/fixtures/docker/compose.yml`, writing no data, and records each answer under `tests/fixtures/influxdb/1.13.1/`, `tests/fixtures/influxdb/2.9.1/` and `tests/fixtures/influxdb/3.12.0-core/`; the package's tests replay those captures.
The servers are `influxdb:1.13.1@sha256:3e3913d3b7512d1749922c8183bbf2a76973dd9f98e1a1e3249c652ec1576fc0`, `influxdb:2.9.1@sha256:db0bdab1e5ad5ee899c127b8c13d9c986a3ced78cd9200dd80a1064bf1533b6e` and `influxdb:3.12.0-core@sha256:624d69bca6bf6fb174aca5a974e1d96e5c5486994e6ae35bc9b4fe02b9520076`.
Each line's `differential/` captures hold how the server split a corpus of texts, and `tests/unit/influxql-differential.test.ts` holds the read policy to refusing every text a server read as more than one statement or as a first statement that is not a read.
The agent boundary captures under `tests/fixtures/influxdb/1.13.1/agent-boundary/` and `tests/fixtures/influxdb/2.9.1/agent-boundary/` are re-recorded by each directory's `run.sh` on fresh servers of the same digests, and the agent read tests replay them.
The manifest's `compatibility` names InfluxDB (InfluxQL) 1.13.1 and 2.9.1.

## Security

On 1.x and 2.x the read policy is the only boundary between a Studio user and `DROP DATABASE`, since the v1 `/query` route runs whatever statement the credential may run.
The credential travels in the one `authorization` header and nowhere else: the route table (`src/routes.ts`) holds no URL key that carries a credential (`u`, `p`), and no write, configure, token, plugin or `/api/v2/` route, so no Flux reaches the server.
On InfluxDB 3 `_internal` holds the server's token table, which is why the package refuses it there and on a server it cannot place.
On InfluxDB 3 Core every token is an admin token (the capture `tests/fixtures/influxdb/3.12.0-core/write-refusal/token-permissions.json` lists one token, with the permission `*:*:*`), so on that line read-only is a property of what the package sends and nothing on the server keeps it.
Every socket dials through the lookup of the socket egress service Studio hands each call, so Studio's egress policy decides which addresses the connection may reach; an open handed no service dials nothing (`src/egress.ts`).
