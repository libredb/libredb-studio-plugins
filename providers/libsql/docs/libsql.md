# libSQL

`@libredb/provider-libsql` connects LibreDB Studio to a libSQL server: a self-hosted `sqld`, or Turso Cloud, which serves the same Hrana protocol.
It serves one engine, `libsql`, and speaks Hrana over HTTP: each statement is JSON in a POST to `/v2/pipeline`, sent through the SDK's request (`@libredb/provider-sdk/net`), with no run-time dependency.
Every pipeline closes its server-side stream in the same request, so the package holds no session on the server.

## Connection

The fields are the manifest's `connection.fields`: `host`, `port`, `user`, `password` and `connectionString`, with port 8080, sqld's own, by default.
The password box is labelled Auth Token.
A connection that names a user sends HTTP Basic, the pair sqld checks when started with `SQLD_HTTP_AUTH`; any other sends its password as a bearer token, and one with neither sends no Authorization header (`src/hrana-transport.ts`).
A field of the wrong type is refused by name, never coerced, and a connection with neither a host nor a connection string is refused before any request (`src/connection.ts`).

A `libsql://` URL in `connectionString` is resolved at open: its host, its port or 443 where it states none, and its token from the `authToken` query parameter or the URL's own password.
A user beside a URL is dropped, so the token still goes as a bearer token.
A connection string that is not a URL is ignored, and the host and port fields are used with the user dropped.
The manifest declares the `libsql://` form for paste, with `authToken` as its query parameter.

### TLS

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` is plain HTTP and every other mode is HTTPS, on which the server's certificate is verified against the runtime's trust store and checked against the connection's host.
No custom authority, client certificate or verification flag is read, so a server the runtime does not trust is refused; a private authority is trusted through the runtime, for example `NODE_EXTRA_CA_CERTS`.
A URL with no TLS mode beside it is HTTPS.

### SSH tunnel

The manifest offers the SSH tunnel.
Through a tunnel the package dials the tunnel's local end and checks the certificate against the far end's host.
A `libsql://` URL whose host is not the tunnel's far end is refused before anything is sent.

## What it supports

`console.execute` honours `params` and `readOnly`; the manifest states `limit-offset` paging, and the package sends each statement as it receives it.
A column read from a table carries its declared type; a computed column or a PRAGMA carries none.
Every integer arrives as a decimal string, and one past 2^53 is handed on as its exact digits (`src/int64.ts`).
The object tree has no container level and four kinds: table, view, index and trigger, the trigger under its table; the Source tab shows the text `sqlite_schema` stores.
A table's detail lists the index SQLite builds for a `UNIQUE` or a non-rowid `PRIMARY KEY` constraint as that constraint's, and the Indexes folder lists the indexes a user created.
Maintenance offers reindex, per table and over the whole database, and the integrity check, which reads its answer, so a corrupt database is a failed check.
The overview, tables, indexes and storage panels are offered; sizes come from `dbstat`, and where `dbstat` is refused every byte figure is left out rather than zeroed.
The overview names the server's version where `GET /version` answers one (Turso Cloud has no such route) beside the embedded SQLite version, and health reports the integrity check and the journal mode.
The manifest's `safeguards` leave every write path, editor, object edit, maintenance and transaction, open.

## What it refuses

Cancel, end scope, transactions, key scan and maintenance preview are not offered: Hrana has no cancel request, and the stream closes with each statement.
Performance, slow queries and sessions panels are not offered, and a panel outside the four is refused by name (`src/monitoring.ts`).
A maintenance operation other than reindex and check is refused with "libSQL servers do not accept ...: only REINDEX and PRAGMA integrity_check are allowed" (`src/maintenance.ts`).
The migration DDL declines to add a foreign key, drop one, or alter a column, since SQLite needs the table recreated for each.

Errors: a statement the engine refused arrives as HTTP 200 with an error step and is a `query` error in SQLite's own words; status 400, 401 or 403 is `authentication`; a request that got no answer is `connection`; a configuration refused before any request is `config` (`src/provider.ts`, `src/errors.ts`).
A redirect is never followed.

## Agent mode and MCP

The manifest makes the engine exposable to MCP with a statement read, and states `agentCredentialForm` `token`: the agent's bearer token is sent instead of the connection's own.
The boundary of an agent's or MCP's read is the token, proven at the open of a read-only session that will be sent statements, every step fail closed (`src/agent-boundary.ts`):

1. The connection sends a bearer token: a user name and password (HTTP Basic) and a connection with no token are refused before anything is sent.
2. The token's JWT claims carry `"a": "ro"` and no claim beyond `exp`, `iat`, `nbf`, `id`, `kid`, `rid`, `iss`, `sub`, `aud` and `jti`, since a claim such as sqld's `"p"` can grant writes.
3. Three writes on a name made fresh for the open, each a no-op on any outcome, are each refused by one server's own read-only refusal in its exact wording: sqld's 403 for the whole request, or Turso Cloud's in-band step with code `BLOCKED`.

A refusal at open is the `execution-profile` kind, with a reason code naming which step refused.
A read-only session that is sent no statement opens unproven.
Each read-only statement goes alone in one request, under the call's deadline; its answer is refused, never cut, past the row budget, past the byte budget, or past the wire cap the byte budget sets (`src/agent-read.ts`).
A write the server refuses for the token is a `query` refusal in the server's words.
The estimate-plan session mode is refused, since libSQL's estimating plan is a statement (`EXPLAIN QUERY PLAN`).
The agent's catalog is read off `sqlite_master` in the one schema `main`, and a selector naming another schema is refused by name (`src/overlay.ts`).
On MCP, `run_read_query` runs a SELECT (a WITH is fine), VALUES, or EXPLAIN, as the manifest's `sqlText.readQueryForms` states.

## Measurements

| Constant | Value | What it bounds |
|---|---|---|
| `DEFAULT_PORT` | `8080` | the port of a connection that names none |
| `DEFAULT_TLS_PORT` | `443` | the port of a TLS connection or a URL that names none |
| `ANSWER_MAX_BYTES` | `268435456` | the bytes an answer may carry when its caller states no bound |
| `MAX_SOCKETS` | `8` | the requests one session has in flight at once |
| `AGENT_PROOF_TIMEOUT_MS` | `10000` | the time each of the open's write probes may take |
| `AGENT_WIRE_EXPANSION` | `6` | the wire bytes one byte of an agent's answer may take |
| `AGENT_ENVELOPE_ALLOWANCE_BYTES` | `1048576` | the envelope beside an agent's rows on the wire |

`tests/unit/operator-docs.test.ts` fails when a row disagrees with the code.

## Measured against a live server

Two live checks drive a built Studio serving this package against real sqld servers, run by hand with `bun run live:libsql` and `bun run live:mcp-read`; neither pins an image of its own.
`tests/live/libsql-live.ts` checks each credential form (a JWT, HTTP Basic, none), a token signed by no key the server holds, a port with nothing on it, bound parameters, a key past 2^53, BLOB and REAL cells, paging, the estimating plan, the tree's four kinds, the Source tab, reindex, the integrity check, the monitoring panels and health.
`tests/live/libsql-mcp-read.ts` checks that only a read-only token opens a read-only connection, that a writable token, a token whose `"p"` claim widens it, HTTP Basic and a server that checks no credential are each refused at open, that every write is refused and the database reads back unchanged, and that the row, byte and time budgets refuse.
The manifest's `compatibility` records sqld 0.24.33 as tested, at `ghcr.io/tursodatabase/libsql-server@sha256:f8ca0134cdded747793888e48591aece07647d9d598d3ac229aabfa93159ca88`.

## Security

Every request dials through the open's egress service (`ctx.socketEgress.lookup`), and an open handed no egress service is refused before anything is dialled (`src/provider.ts`).
So Studio's private-host guard, where enabled, applies to every libSQL request, at the literal address and at the resolved one.
The request never uses `fetch`, the runtime's global agent or a proxy variable, so no proxy carries a request or its credential.
The version probe answers "no version" on a redirect, which it never follows.
No error message the package raises carries the connection's credential (`src/errors.ts`).
