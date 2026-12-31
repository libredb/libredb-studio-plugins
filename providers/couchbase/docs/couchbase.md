# Couchbase

`@libredb/provider-couchbase` connects LibreDB Studio to a Couchbase cluster: SQL++ over the query service and reads over the cluster management REST API, with no native dependency and no use of the binary key-value protocol.
The engine's full declaration is the manifest, `libredb-provider.json`.

## Connection

The fields are `host`, `port` (8091 by default), `user`, `password`, `database` (the bucket) and `connectionString`.
A connection string is `couchbase://host/bucket` or `couchbases://host/bucket`; the manifest reads `couchbases://` as TLS mode `require` with port 18091.
The `host` field wins over the connection string's host, and the `database` field over the bucket its path names (`src/connection.ts`).
A port in the connection string is never used, because a `couchbase://` URL carries the key-value port, not the management port.
A connection that names neither a host nor a connection string, or no bucket, is refused by name before anything is sent.
The user and password are sent as HTTP Basic authentication on every request.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full` (`src/http-transport.ts`).
`disable` is plain http, so the password crosses the network unencrypted.
`require` encrypts without checking the certificate, and every verifying mode checks the chain against the pasted authority or the runtime's trust store and the certificate against each host dialled, unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
With no port, the management port is 8091, or 18091 under TLS, and the SRV record `_couchbases._tcp.<host>` is looked up first, as a Capella endpoint advertises one.
The query service's address is discovered from `/pools/default/nodeServices`: a node's external alternate address wins over its own host name, and 8093 (18093 under TLS) on the connection's host is the fallback.

The open reads `/pools/default`, which proves the credentials, then the bucket's path, refusing a bucket the cluster answers 404 for.
An SSH tunnel is refused by name, because the query service is on another port at the address the cluster advertises.

## What it supports

Couchbase is not read-only: the manifest states `writeReach` open on every write path, and the editor sends a statement as written.
The tree has two container levels, bucket and scope, and lists collections, functions (with their source) and indexes (`src/objects.ts`).
A collection's columns are inferred from a sample of its documents (`INFER`), so they describe the sample, not a declared shape; a collection that cannot be inferred shows no columns (`src/introspect.ts`).
A statement on a keyspace with no usable index (error 4000) is refused with the `CREATE PRIMARY INDEX` statement that fixes it.

The plan is SQL++ `EXPLAIN`, which never runs the statement (explain format `couchbase-json`, `src/plan.ts`).
Every monitoring panel is offered; a panel that reads a `system:` keyspace the user's roles do not reach answers empty rather than failing.
Maintenance offers Update Statistics (Enterprise Edition only: a Community Edition cluster's refusal is passed on as it is), Build Deferred Indexes and Cancel Request, which deletes the request's row from `system:active_requests`.

### How rows are read

A result that ends within 256 KiB and 10,000 rows is answered whole, with its count, its warnings and the server's own time.
A larger one is read as Studio asks for its rows (`StatementAnswer` in `src/http-transport.ts`), so it takes no more memory than the page that shows it.
Couchbase sends its count, its warnings and its time behind the last row, so of such a result the count and the warnings are known once it was read to its end, and the time shown is the one until its first rows came.
An error that Couchbase meets after the first rows also comes behind them, and fails the page that reaches it.

- A statement that only reads is ended on the server once its page is full, its call is cancelled or its session closes, by closing its connection.
- Any other statement runs to its end, or to the time limit it was sent with: the page, the cancel and the close of the session wait for it, and the rows nobody asked for are read and dropped.
  To stop such a statement on the server, use Cancel Request under maintenance; what it had written until then stays.
  Couchbase stops a write whose connection is closed and keeps what it had written until then.
- A statement only reads when its first word is `SELECT`, `WITH`, `FROM`, `EXPLAIN` or `INFER` and it calls no function by a path, such as `inventory.f(1)` or `default:f(1)` (`src/reading.ts`).
  Such a function is a user's own, and a JavaScript one of the Enterprise Edition may write.
- A result is whole only when Couchbase ends it with the status `success`, which it does for every statement that ran to its end.
  With any other status, such as the `stopped` of Cancel Request, the statement fails, and the message names the status and says that the rows are not the whole result.
  Where nobody says how a statement that may write ended, since its connection broke off or its answer did not come, the message says that it may have done a part of its work.
- One row may take 32 MiB as Couchbase sends it, 1,000,000 values, and 255 levels of lists and objects with the row itself counted; a larger one is refused with what to select instead.
  A statement that may write runs to its end first, and the message says so.
- The rows of a `SELECT *` or `SELECT t.*` may bring new columns until the last one, up to 65,536.
- A list of `SELECT RAW` with more than 250,000 items inside its own lists and objects shows those as text, which the result says.

A session reads up to eight results at once, and a further statement waits for one of them to end or close, while the tree and the panels have connections of their own.
A statement that waited is sent with what is left of its time as its limit, and one that may write is not sent when that is less than a second.

**A result that waits to be read holds one of the query service's servicers.**
A node has a fixed number of them for `request_plus` statements, which all of Studio's are: 32 on a node of 2 CPUs (`plus-servicers` in the query settings).
With 31 results waiting, other statements answered in 1 to 2 ms; with 32, a `SELECT 1` got no answer from anybody's session until one of the 32 was let go.
Statements sent with `not_bounded` were not held up.
So four sessions with eight results waiting each hold up everybody's `request_plus` statements on such a node; close a page that is no longer needed, set a statement timeout, or raise `plus-servicers`.
The server ends a waiting result at the statement's own time limit, and Studio then says that the time ended.

## What it refuses

Bound parameters, a page offset, a transaction, a statement's cancel by its run id and a key scan are not offered; positional parameters that arrive anyway are refused by name.

Agent mode and MCP may run statements (`agentExecution` and `mcp.statementRead` are granted), under a boundary of the user's roles (`src/agent-boundary.ts`):

- the user's only roles must be `query_select` on named scopes of the connection's bucket, read from `GET /whoami` with a group's roles included; a role on every scope (which reaches the bucket's `_system` scope), on another bucket, or any other role is refused by name, and a user with no role is refused too;
- the server must prove it enforces the role: the user is asked to DELETE one key with a fresh random suffix, and anything but the role's refusal (code 13014) refuses the profile;
- both checks run at the open and again before every agent statement, keeping no verdict between calls;
- only one statement whose first keyword is `SELECT` or `WITH` is sent, because such a user may still run `UPDATE STATISTICS`, `BEGIN WORK`, `PREPARE` and the `EXECUTE` of another user's prepared statement;
- a result past its row or byte budget is refused, never cut (`src/agent-read.ts`), and a plan estimate is refused.

Community Edition refuses to grant `query_select`, so every Community Edition user is refused by its roles.
The query service's `readonly` request flag is sent with each agent statement as defence in depth only: it lets `UPDATE STATISTICS` through.

## Measured against a live server

`tests/live/couchbase-large-result.ts` reads large results from a Couchbase 8.0.2 Community it starts itself, under Bun and under Node with an old space of 96 MiB, and `.github/workflows/live-checks.yml` runs it (`bun run live:large-result` runs it here, and needs Docker).
It checks the rows of 250 MB and their order, a page and what is left of its statement on the server, a document of 15 MB, a failure in the middle of the rows, writes whose rows are not read, and ten results at once beside the tree.

The captures under `tests/fixtures/couchbase/8.0.2/agent-boundary/` record what Couchbase Server answered the agent boundary's probes, recorded by its `run.sh` against `couchbase/server:enterprise-8.0.2` (`sha256:ad3718cf1e52acee2818a1913f80a5d3cfdaedd181947d84fa7d6765d20a079d`) and `couchbase/server:community-8.0.2` (`sha256:5e3b3897fc8ee39f9fcfe697763ea22058e43a4b502e68e11ad212b6e1d96fcf`).
`tests/unit/agent-boundary.test.ts` holds the boundary to those answers.
The manifest's `compatibility` names Couchbase 8.0.2.

## Security

- Every request dials through the socket egress service Studio's host passes on each call, for the management host and for every host the cluster advertises; an open handed no service is refused by name (`src/provider.ts`).
- A 3xx answer is refused and never followed; the refusal names the status and the target's origin, and is reported as a connection failure (`src/http-transport.ts`).
- No proxy variable is read and nothing is decompressed.
- An answer of the tree, a panel or maintenance is counted as it streams and refused past 16 MiB or 1,000,000 values, and an agent statement's past the agent's own byte bound.
- An editor's result has a bound for each row and one of 16 MiB for what stands beside the rows.
