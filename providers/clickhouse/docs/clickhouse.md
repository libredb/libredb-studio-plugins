# ClickHouse

`@libredb/provider-clickhouse` connects LibreDB Studio to a ClickHouse server over its HTTP interface; the native protocol is not used.
It serves one engine, `clickhouse`: each statement is the text body of a POST to `/`, sent through the SDK's request (`@libredb/provider-sdk/net`), with no run-time dependency.
No `session_id` is pinned, so the package holds no session on the server between statements.

## Connection

The fields are the manifest's `connection.fields`: `host`, `port`, `user`, `password`, `database` and `connectionString`, with port 8123 by default and 8443 over TLS.
A connection that names a user sends HTTP Basic; one that names none sends no Authorization header, which the server answers as its `default` user.
A connection that names no database uses the user's default database, which is `default` unless the user was given another.
Studio can fill `database` from the server's own list of databases, the ones the object tree shows, which leaves out `system`, `information_schema` and `INFORMATION_SCHEMA`.
A field of the wrong type is refused by name, never coerced, and a connection with neither a host nor a connection string is refused before any request (`src/connection.ts`).

A `clickhouse://`, `http://` or `https://` URL in `connectionString` is resolved at open into the host, port, user, password and database.
`https://` asks for TLS and port 8443, `http://` turns TLS off and is refused beside a TLS mode that encrypts, and `clickhouse://` leaves the connection's TLS mode as it is.
A malformed percent escape in the URL is refused by the component's name, never its text.

### TLS

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` is plain HTTP and every other mode is HTTPS, on which the server's certificate is verified against the runtime's trust store and checked against the connection's host.
No custom authority, client certificate or verification flag is read, so a server the runtime does not trust is refused as a TLS failure; a private authority is trusted through the runtime, for example `NODE_EXTRA_CA_CERTS`.

### SSH tunnel

The manifest offers the SSH tunnel.
Through a tunnel the package dials the tunnel's local end, connection string or not, and checks the certificate against the far end's host.
A connection string that names a host other than the tunnel's far end is refused at open, before anything is sent.

## What it supports

`console.execute` honours `readOnly`, and not `params`: the HTTP interface binds named parameters only.
The manifest states `limit-offset` paging, and a statement that ends in `FORMAT <name>` or in a `SETTINGS` clause is left unpaged (`sqlText.paging.unpagedEndings`).
The result format is a request parameter (`default_format=JSONCompact`), and a statement that chooses its own format is answered as one text column (`src/results.ts`).
64-bit integers and decimals are asked for quoted, so they arrive as their exact digits; a float's `nan`, `inf` and `-inf` arrive as their words; column types are the server's, verbatim.
A write's row count is the `X-ClickHouse-Summary` header's `written_rows`, which is zero for a queued mutation such as `ALTER TABLE ... UPDATE`.
A failure while the answer streams still answers status 200, and the server then closes the connection behind its message; the reader finds the `X-ClickHouse-Exception-Tag` fence and raises the exception with its code.
With `http_write_exception_in_output_format` on, the server ends the JSON answer regularly instead and writes the exception into it, as its member `exception`; the reader raises that one the same way.
The setting is off by default on 26.7.1.1315, and on by default on 24.8.14.39 and 25.3.14.14 (measured).
An answer in a statement's own `FORMAT` is handed over as the text it is, also where the server wrote an exception into it.

Each editor statement runs under the server's own deadline (`max_execution_time`, at least one second) and under a query id the package makes for it.
`console.cancel` sends `KILL QUERY ... SYNC` for that query id on a request of its own, so a cancel reaches only the statements this session sent (`src/cancel.ts`).
It has four sockets apart from the session's eight, so it is sent also while large results hold all of those.
A run whose request is aborted is stopped the same way, also where the caller gave it no id.
A statement whose request is aborted while it still stands in line for a socket is not sent, and neither is a read that is cancelled there, although that cancel answers that nothing was stopped.
A run is cancelled by one `KILL` at most; every cancel of it answers that one `KILL`'s outcome, and the session keeps that outcome for its newest 64 stopped runs.
A `KILL` needs `SELECT` on `system.processes`, also for a statement of the user's own (measured on 26.7.1.1315).
A cancel whose `KILL` stopped nothing, without that right or because the server did not know the statement yet, answers so.
The connection of a read is closed then: one that sends rows ends there, and one that still computes runs on to its end or its deadline.
Any other statement is left to its own answer, which says what it wrote.
The session's close closes the connections of its statements and kills the reads among them, since a server that still computes does not notice a closed connection.

### A large result

A result is read from the server as Studio asks for its rows (`src/reading.ts`), so a large one takes no more memory than the page that shows it.
One that ends within 256 KiB and 10,000 rows is answered whole; of a larger one the server waits with the rows nobody has asked for yet.

- A statement that begins with `SELECT`, `FROM`, `SHOW`, `DESCRIBE`, `DESC` or `EXISTS` is ended on the server once its page is full: its connection is closed and its query killed.
  So is one that begins with `WITH`, unless the word `INSERT` stands in its code.
  Its row count is stated only where it was read to its end.
  The page waits for that `KILL` for two seconds at most.
- One row may take 32 MiB, as ClickHouse sends it, which is a page of Studio; a larger one is refused with what to select instead.
  One of more than about 1 MiB is announced to Studio before the rest of it is read, so Studio makes room for it.
- Where the arrays, maps, tuples and documents of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the text ClickHouse wrote, and the result says in which columns.
  Parsed, they could take many times the size of that text.
- Any other statement is read to its end, with the rows past the page dropped, and its count is stated.
- A cancel while rows wait ends the statement, and the next page says that the query was cancelled.
- A waiting result holds one of the session's eight sockets, and a ninth request stands in line until one of them ends.
- ClickHouse ends an answer of which nothing is taken for as long as its `http_send_timeout`, 30 s by default.
  A setting sent with the statement does not change that; the failure names the wait.
- A result in a format of the statement's own is one text, so it is read whole, up to 16 MiB.

### The tree and the Source tab

The object tree has one container level, the database, and five kinds: table, view, materialized view, dictionary and function.
Listings read `system.tables` and `system.functions`, which the server filters to what the user may see, and `system.dictionaries` in a statement of its own, so a user refused that table sees only the dictionary folder unavailable.
The Source tab shows the statement the server publishes: `system.tables.create_table_query` for a table, view, materialized view or DDL dictionary, and `system.functions.create_query` for a SQL function.
A DDL dictionary's credential comes back as the server's own `[HIDDEN]` placeholder, under `format_display_secrets_in_show_and_select = 0`, the default; the text is the statement the server publishes, not a credential lost on the way.

### Maintenance and monitoring

Maintenance offers `optimize` (`OPTIMIZE TABLE ... FINAL` on one table), `analyze` (part statistics from `system.parts`, for one table or the whole database) and `kill` (a running query by its id); each refuses a run without the target it needs.
Maintenance quotes every name with ClickHouse's own rule, the backslash escaped before the quote (`src/maintenance.ts`).
All seven monitoring panels are offered; a panel degrades to empty only on access denied (497) or an absent table (60), such as a server with no query log.
Health reports the overview's connections and size, the cache ratio, the slowest queries and the sessions.
The manifest's `safeguards` leave every write path, editor, object edit, maintenance and transaction, open.

## What it refuses

End scope, transactions, key scan and maintenance preview are not offered.
The manifest declares no foreign key, and the migration DDL declines foreign keys and index changes.

Errors are keyed on the server's numeric exception code (`src/errors.ts`): authentication failed or access denied is `authentication`; codes 159 and 209 and a client deadline are `timeout`; 394 is `cancelled`; 210 and a request that got no answer for a network reason or a refused redirect are `connection`; any other server code is `query`, in the server's own words; a failure with no server code and no network cause is `database`.
A configuration refused before any request is `config`, and an answer past one of its bounds (see Measurements) is refused, never cut, with what to ask for instead.

## Agent mode and MCP

The manifest makes the engine exposable to MCP with a statement read, and states `agentCredentialForm` `pair`.
The boundary of an agent's or MCP's read is the engine's: every request carries `readonly = 1`, under which the server refuses every write, DDL, `SYSTEM` statement, grant, temporary table and change of a setting with code 164 (`src/agent-read.ts`).
What `readonly = 1` leaves open is the user's to hold, so a read-only session that will be sent statements proves its user at open, every step fail closed (`src/agent-boundary.ts`):

1. The server is a release whose lists were checked, 26.7, or 26.9 at 26.9.23.15 or later, and `getSetting('readonly')` answers 1.
2. `SELECT 1 SETTINGS readonly = 0` is refused with code 164, and `CREATE DATABASE IF NOT EXISTS` on the bound database is refused with 164 or 497.
3. `SHOW GRANTS FINAL`, the user's grants merged with every role granted to it, holds only reads on a named database or table outside `system` and `INFORMATION_SCHEMA`, without the grant option.
4. `system.query_log` and `system.user_query_log` are each refused (497) or absent (60).
5. Every table `system.tables` shows the user uses a local storage engine, no view among them has SQL SECURITY `DEFINER` or `NONE`, and `system.dictionaries` is unreadable to it or empty.
6. `system.functions` lists no function whose origin is neither `System` nor `SQLUserDefined`.

The open's refusal is the `execution-profile` kind, and its sentence names the step that refused and what the user holds.
The proof runs at open only: a grant added after the open is seen at the next open.
A read-only session that is sent no statement opens unproven.

A user the open admits:

```sql
CREATE USER libredb_agent IDENTIFIED WITH sha256_password BY '<secret>';
GRANT SELECT ON demo.orders, SELECT ON demo.customers TO libredb_agent;
```

On 26.9, step 4 needs `system.user_query_log` refused or absent for that user; the MCP live check disables the user query log in the server's configuration for this.

Each read-only statement carries its budget as server settings: `max_execution_time` from the time left, `max_result_rows` with `result_overflow_mode = throw` (a result past the row budget is refused with code 396), and `cancel_http_readonly_queries_on_client_close = 1`.
Its answer is refused, never cut, past the row budget, past the byte budget, or past the wire cap the byte budget sets.
Before any request the package refuses the table functions that reach another server, `remote`, `remoteSecure`, `cluster` and `clusterAllReplicas`, quoted names and `\xHH` escapes included, and a statement whose literal or comment never closes; that refusal is `refused-before-send`.
The estimate-plan session mode is refused, since the estimating plan is the `EXPLAIN json = 1, indexes = 1` prefix the agent composes.
On MCP, `run_read_query` runs a SELECT (a WITH is fine), or EXPLAIN without ANALYZE, as the manifest's `sqlText.readQueryForms` states.

## Measurements

| Constant | Value | What it bounds |
|---|---|---|
| `DEFAULT_PORT` | `8123` | the port of a plain HTTP connection that names none |
| `DEFAULT_TLS_PORT` | `8443` | the port of a TLS connection that names none |
| `ANSWER_MAX_BYTES` | `33554432` | the bytes of an answer read whole: the tree, the Source tab, the panels and maintenance |
| `ROW_MAX_BYTES` | `33554432` | the bytes of one row of an editor answer, and of what follows its rows, such as the totals |
| `COLUMNS_MAX_BYTES` | `16777216` | the bytes of an editor answer's columns |
| `OWN_FORMAT_MAX_BYTES` | `16777216` | the bytes of an answer in the statement's own `FORMAT` |
| `FAILURE_MAX_BYTES` | `1048576` | the bytes kept of a refused statement's answer: the first where it begins with the exception, those from the exception on where the JSON answer tells it, the last otherwise |
| `MAX_SOCKETS` | `8` | the requests one session has in flight at once, a result whose rows wait among them |
| `MAX_SOCKETS_ASIDE` | `4` | the `KILL`s it has in flight beside them |
| `STATEMENT_END_DEADLINE_MS` | `2000` | the time a finished page or the session's close waits for its `KILL`s |
| `AGENT_PROOF_TIMEOUT_MS` | `10000` | the time each of the open's probes may take |
| `AGENT_ENVELOPE_ALLOWANCE_BYTES` | `1048576` | the envelope beside an agent's rows on the wire |

## Measured against a live server

Two live checks drive a built Studio serving this package against a real ClickHouse server, run by hand with `bun run live:clickhouse` and `bun run live:mcp-read`.
`tests/live/clickhouse-live.ts` sets up `clickhouse/clickhouse-server` at the version the manifest's `compatibility` names, 26.7.1.1315, and checks the credential and connection failures, 64-bit and decimal digits, non-finite floats, column types, a statement's own format, unpaged SETTINGS, paging, write counts, a refused statement's code, the plan, the tree's five kinds, the Source tab with a dictionary's credential hidden by the server, optimize, table statistics, the monitoring panels and health.
`tests/live/clickhouse-mcp-read.ts` checks that each user holding something `readonly = 1` leaves usable is refused at open, that every write is refused by the tool and by the server, that a remote table function is refused before it is sent, that the server reads back unchanged, and that the row, byte and time budgets refuse.
`tests/live/clickhouse-large-result-live.ts`, which CI runs, starts the same version and reads results of up to three million rows: it checks the page, the count, that nothing of a statement runs on after its page, a cancel while rows wait, a failure in the middle of the rows, a run stopped by its abort and by the session's close, a row of 30 MB, the bounds and a value of every type.
Measured there under Node with an old space of 256 MiB: 500 rows of a million are answered in 30 ms, a page of 32 MiB in 0.9 s with the process grown by 242 MiB, and a row of 30 MB whose text takes two bytes a character in 0.4 s; over the whole run it grew by at most 425 MiB.
No image digest is pinned; the manifest's `compatibility` lists 26.7.1.1315 as tested.

## Security

Every request dials through the open's egress service (`ctx.socketEgress.lookup`), and an open handed no egress service is refused before anything is dialled (`src/provider.ts`).
So Studio's private-host guard, where enabled, applies to every ClickHouse request, at the literal address and at the resolved one.
The request follows no redirect, reads no proxy variable, and counts the answer as it streams (`src/http-transport.ts`).
Through an SSH tunnel the package dials only the tunnel's local end, and a connection string naming another host is refused, so no request reaches a server past the tunnel the connection asked for.
The manifest's paste form is a catch-all (`catchAll: true`) over `clickhouse://`, `http://` and `https://`, so an HTTP address pasted into the connection-string box that no other engine claims selects ClickHouse.
No error message the package raises carries the connection's credential (`src/errors.ts`).
