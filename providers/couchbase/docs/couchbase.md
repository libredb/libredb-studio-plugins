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

No live test in this package measures a server; what it holds are recorded captures.
The captures under `tests/fixtures/couchbase/8.0.2/agent-boundary/` record what Couchbase Server answered the agent boundary's probes, recorded by its `run.sh` against `couchbase/server:enterprise-8.0.2` (`sha256:ad3718cf1e52acee2818a1913f80a5d3cfdaedd181947d84fa7d6765d20a079d`) and `couchbase/server:community-8.0.2` (`sha256:5e3b3897fc8ee39f9fcfe697763ea22058e43a4b502e68e11ad212b6e1d96fcf`).
`tests/unit/agent-boundary.test.ts` holds the boundary to those answers.
The manifest's `compatibility` names Couchbase 8.0.2.

## Security

- Every request dials through the socket egress service Studio's host passes on each call, for the management host and for every host the cluster advertises; an open handed no service is refused by name (`src/provider.ts`).
- A 3xx answer is refused and never followed; the refusal names the status and the target's origin, and is reported as a connection failure (`src/http-transport.ts`).
- No proxy variable is read and nothing is decompressed.
- An answer is counted as it streams and refused past 16 MiB on the editor's requests, or past the agent's own byte bound on an agent statement.
