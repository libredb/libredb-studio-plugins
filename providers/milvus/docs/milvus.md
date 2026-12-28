# Milvus

`@libredb/provider-milvus` connects LibreDB Studio to a Milvus vector database over gRPC, read-only apart from Load and Release.
It serves one engine, `milvus`, through its own client (`src/grpc-client.ts`) over the SDK's gRPC entry (`@libredb/provider-sdk/grpc`), with a stub filtered to a closed allowlist of 23 RPCs (`MILVUS_ALLOWLISTED_RPCS`), whose only state changes are LoadCollection and ReleaseCollection.
The descriptor is generated from Milvus's vendored API protos by `scripts/generate-milvus-descriptor.mjs` into `src/proto/descriptor.ts`.

## Connection

The fields are the manifest's `connection.fields`: `host`, `port`, `user`, `password` and `database`, with port 19530 by default; an empty database means `default`.
The host box also takes a pasted `http://` or `https://` address, split into host and port (`connection.hostUriSchemes`).
A user name is at most 32 characters and starts with a letter (`src/connection-options.ts`).
With a user, the package sends `user:password` in the `authorization` metadata of every call; with none, it sends the password box (labelled "Password or token") as a token.
The manifest's `connection.credentialWarnings` state two warnings the connection dialog shows: the documented default `root` pair, and a read-only seed with no password, since a server with authorization off, its default, accepts any credential or none.

### TLS

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` is plaintext, `require` encrypts without verifying the certificate, and the verifying modes check it unless the connection carries `rejectUnauthorized: false`; a client certificate and key are sent to a server that asks for them.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
A password or token is sent without TLS only to a loopback address or `localhost`, or through an SSH tunnel, and anything else is refused before any channel opens (`src/plaintext.ts`).

### SSH tunnel

The manifest offers the SSH tunnel.
The package dials the tunnel's local end, while its sentences, the plaintext rule and the certificate's identity use the far end.

## What it supports

The console text is one request: optional comment lines, one `POST /v2/vectordb/<route>` line (`POST <route>` also works), and one JSON object with that route's Milvus REST v2 body keys.
The 15 routes (`src/routes.ts`) are each a read: databases, collections, statistics, load state, partitions, indexes and aliases, and the entity query, get, search and hybrid search.
The manifest states them as console data (`editor.language.consoleData`), and every body key is checked against a closed set, an unknown key refused by name (`src/request.ts`).
Nothing loads implicitly: a query, get or search on an unloaded collection is refused, naming its load state.

An entity is a row: its static fields in schema order, then the dynamic field's keys in first-seen order, a key a static field shadows shown as `$meta.<key>` (`src/results.ts`).
A row holds only the dynamic keys its own `$meta` holds, so a key a row lacks is left out of that row.
A search adds `distance`, `$query` when it asks more than one query, and `$group` for a grouped search.
Every Int64 reaches the wire with exactly its digits and is shown as exact digits.

`console.execute` honours `readOnly`, and `console.cancel` stops a running or queued request by its run id.
A request asks for at most 1,000 rows, and its other bounds are `MILVUS_BOUNDS` in `src/routes.ts`; a result is built up to 8 MiB with rows dropped whole past it, and a text cell is cut at 65,536 characters.
A session keeps at most four calls in flight, and every session of the process at most sixteen, with a queue of 64 (`src/provider.ts`, `src/limiter.ts`).
Each request has a deadline D in whole seconds, floored (`src/time.ts`): 10 s for the open, a surface call, a panel, a preview and a maintenance run, and the call's own time for a console request and an agent read; each RPC's gRPC deadline is 30 s for Query, Search and HybridSearch and 10 s for every other, capped by what is left of D.

The tree lists databases and their collections, with each collection's fields, indexes and partitions; the Source tab shows the collection's description, indexes, partitions, aliases, load state and statistics (`src/source.ts`).
The monitoring panels offered are the overview, tables and indexes; health is CheckHealth, which Test Connection reads after a good open.
Maintenance offers Load and Release per collection, each with a preview, and Release is confirmed by the collection's exact name (`src/maintenance.ts`).
One load runs at a time per session, and a Load polls GetLoadingProgress for at most 10 s inside the run's deadline.

## What it refuses

The manifest's `safeguards` state the editor, object edit and transaction write paths as absent, and maintenance as gated by `refuseReadOnly` (`src/write-policy.ts`): a read-only connection refuses Load and Release before any request.
End scope, transactions and key scan are not offered, nor the performance, slow queries, sessions and storage panels.
`functionScore`, `functionChains` and `searchAggregation` are refused by name (`MILVUS_PERMANENT_REFUSALS`), and text query data is accepted only for a field a BM25 function produces.
A query that names `orderByFields` is refused by name on a server before 3.0, before anything is sent (`src/versions.ts`).
The error table (`src/error-table.ts`) reads the gRPC code, the failed RPC and the server's status: authentication, privilege, missing object, refused request and not-loaded failures each have a sentence, TLS and unreachable endpoints are connection failures, and a deadline is a timeout.

## Agent mode and MCP

Agent mode and MCP's `run_milvus_read` read Milvus's metadata through one boundary, held by the package (`src/metadata-request.ts`, `src/read-only-proof.ts`, `src/metadata-read.ts`) and by the server.
The request language is `milvusrpc`, stated as data in the manifest's `statementLanguageData`, read by the function table's `milvusAgentRequest` (`src/language.ts`).

1. **What a request may be.**
   One database, collection, schema, statistics, load state, partition, index or alias read, in the connection's own database.
   A query, get or search is refused before anything is sent.
2. **The read-only proof.**
   At the open and again before every request, with no verdict kept, the server must refuse the user the list of users, and every privilege the user's roles and `public` grant must be a read.
   A connection naming no user, root, the admin role, a role that writes, loads or releases, an unknown privilege group and a server with authorization off are refused.
3. **The data scope.**
   A call that names a collection is sent only when the user's own collection list holds it, so a collection outside the user's grants reads as one that does not exist.
4. **Metadata only.** Every answer is projected through the manifest's `safeguards.metadataOnly` to names, counts and flags; a result past the row or byte budget is refused, never cut, and an estimating plan is refused.

The open reports the engine user as the Milvus user name, the part before the colon of a `user:password` token with no user, or the word `token` for a token with no colon (`src/connection-options.ts`).

## Measured against a live server

The manifest's `compatibility` names Milvus 3.0.2, tested as `milvusdb/milvus@sha256:5f13bf88e110a517911c3e6dd8172454e90042c21e606a868084615a4302c8a0`; Milvus Lite, clusters, 2.6 and older and Zilliz Cloud are not claimed.
The fixture servers of `tests/fixtures/docker/README.md` run that image: plaintext, one-way TLS and mutual TLS, each with authorization on.
`tests/live/milvus-live.ts` checks, through a built Studio, the default root pair and `reader`, a refused password and an empty port, each of the 15 routes, the vector cells of `tests/fixtures/vector/milvus/expected-cells.json` as 32-bit floats, sparse dynamic rows, a write route refused before sending with row counts unchanged, the tree, Source, panels, health, Release and Load with their previews and their read-only refusal, and both TLS servers.
`tests/live/milvus-mcp-read.ts` checks that each metadata read answers exactly the manifest's metadata-only columns, that a query, get, search and write are refused unsent, that root is refused at open, and that a user reads only the collections its grants list.
Both are run by hand with `bun run live:milvus` and `bun run live:mcp-read`.
The recorded captures the tests replay are under `tests/fixtures/milvus/3.0.2/`: `agent-boundary/` and `mcp-scope/` are written by their `run.sh` against digest-pinned 3.0.2 servers, and `tests/live/milvus-evidence.ts` writes the gRPC captures (`tests/fixtures/milvus/README.md`).

## Security

The channel dials through the open's socket egress service (`src/egress.ts`), and a call without the service dials nothing, so Studio's private-host guard, where enabled, applies to the Milvus dial.
A refusal of the service reaches Studio as itself, never as the server's answer.
The package dials only the connection's host and port: no proxy variable is read and no address a server names is dialled.
A request the Milvus server itself makes is not one the package dials, so no egress guard covers it.
`require` sends the password to a peer whose certificate is not verified.
Every server text is shown after the package's own sentence, and a text that holds any form of the configured credential is withheld whole (`src/server-text.ts`); a server that returns the credential in a form the package does not list is not caught.
A server text longer than 65,536 characters is left out, and a sentence that says so stands in its place.
GetMetrics needs no privilege on 3.0.2, so Milvus RBAC hides neither the topology nor other databases' row counts from any authenticated user; the overview drops node addresses from its answer (`src/monitoring.ts`).
A `dbName` in a request body overrides the connection's database, so only Milvus RBAC on a user that is not root scopes a connection to one database.
Read-only mode binds only when the server has authorization enabled: with `authorizationEnabled: false`, its default, Milvus accepts any credential or none.
A load the server continues after Load's poll is not covered by the one-load lock.
On 3.0.2 the management port 9091 answers without authentication, its state-changing paths included (`tests/fixtures/docker/README.md`); keep it off the network.
