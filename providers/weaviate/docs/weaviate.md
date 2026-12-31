# Weaviate

`@libredb/provider-weaviate` connects LibreDB Studio to a Weaviate server over its REST API, and over GraphQL for the searches a server older than 1.39.7 does not serve over REST, with an HTTP client of its own (`src/rest-client.ts`) over the SDK's text transport and no run-time dependency.
It reads only: every request it can send is one of 17 read routes, and it has no object edit, maintenance operation or transaction.

## Connection fields

| Label | Key | What it does |
|---|---|---|
| Host | `host` | The server's name or address; a pasted `http://` or `https://` address, such as a Weaviate Cloud endpoint, is split into Host and Port. |
| Port | `port` | 8080 by default. REST and GraphQL are two paths on this port; the gRPC port 50051 is never dialled. |
| API key or token | `password` | An API key or an OIDC access token, sent as one `Authorization: Bearer` header. No other header is ever set, so a model provider's key such as `X-OpenAI-Api-Key` cannot reach the server (`src/connection-options.ts`). |

Weaviate has no user name, so a connection that names a `user` is refused before anything is sent (the manifest's `connection.refused`).
An OIDC token is pasted, never obtained or refreshed by the package, so an expired one is refused by the server like any other.
The SSL modes are `disable` (plain HTTP), `require` (TLS without verifying the certificate), `verify-system`, `verify-ca` and `verify-full`; plain HTTP sent to a TLS port fails with a sentence asking for an SSL mode (`src/error-table.ts`).
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
An SSH tunnel is offered: the package dials the tunnel's local end, and checks the certificate and the plain-HTTP rule against the far end.
A server older than 1.37 opens with the manifest's `below-floor` caution.

## What it supports

- The console runs one request per run: optional comment lines, one `METHOD /v1/path` line with an optional query string, and for `POST` one JSON object, as Weaviate's REST reference writes it.
  The 17 routes are the meta, schema, collection, shard, tenant list, tenant, alias list, alias, node and collection-node reads, the object list and read by id, the BM25, hybrid, near-vector and near-object searches, and the aggregate (`src/routes.ts`).
- A search is written in the REST shape and sent over REST or GraphQL as the server's version decides (`src/versions.ts`): 1.39.8 and later answer every search over REST, 1.39.7 answers near-vector over GraphQL and the rest over REST, and an older server, or one whose version was not read, answers every search over GraphQL.
  A server that answers that GraphQL is disabled has the search sent once more over REST, and the result names the path that answered.
- The tree lists collections from one `GET /v1/schema`, which also gives each collection's columns: `$id`, its properties, then its vectors.
- The Source tab shows `Schema` (the class definition) and `State` (aliases, then shards with the exact object count, or the tenant count and the first 1,024 tenants with their statuses).
- A collection click runs `GET /v1/objects?class=<collection>&limit=50`, and Generate Request writes a near-vector search over the first vector (`src/generators.ts`).
- Monitoring offers the overview, the Tables panel (an exact count per single-tenant collection, the first 200 by name) and the index panel; health is `GET /v1/.well-known/ready`.
- A run can be cancelled by its run id, which closes its socket.

## What it refuses

- A request that matches none of the 17 routes, and every body or filter key a route does not declare, at any depth (`src/request.ts`).
- Every search that makes the server send the user's text to a model: near-text, `singlePrompt`, `groupedTask`, `rerank`, and hybrid with an `alpha` other than 0 (the server's default is 0.7).
- A request naming a tenant that is not HOT: the package reads the tenant's own record first, since any data read of a COLD tenant on a collection with `autoTenantActivation` on sets it HOT.
- A request past the console's bounds (`WEAVIATE_BOUNDS` in `src/routes.ts`): more than 1,000 rows, a filter over 65,536 bytes, 256 conditions or depth 8, among others.
- An API key or token over plain HTTP, unless the host is a loopback address or `localhost`, or an SSH tunnel carries the connection (`src/plaintext.ts`).

An answer is read up to 16 MiB, a result is built up to 8 MiB with rows dropped whole past it, and a text cell is cut at 65,536 characters; a vector cell is never cut.
An answer may hold 4,194,304 values, which lists of numbers of one or two digits can pass in those bytes, and 1,000,000 lists and objects among them; an object with a member named by a number, such as `2024`, counts as ten values, and an answer past either is refused.
A metadata route has 10 s and a read or search 30 s of the call's deadline.
A session keeps at most four calls in flight, the process at most sixteen, with a queue of 64.

## Agent mode and MCP

Agent mode and the MCP tool `run_weaviate_read` read metadata only, in the `weaviateapi` language: the meta, schema, collection, shard, tenant, alias and node reads, and `POST /v1/aggregate/{collection}` with `tenant` and `returnMetrics` only (`src/metadata-request.ts`).
An object list, a read by id, every search, and an aggregate with `where` or `groupBy` are refused before anything is sent.
A connection with no key is refused, and at the open and before every request `GET /v1/users/own-info` must show at least one role, no OIDC group, and only actions among the built-in `viewer` role's twelve read actions (`src/metadata-read.ts`), so the root user, an administrator, a role that writes and a server with RBAC off are refused.
A shard read or count of a multi-tenant collection that names no tenant is refused, since it would wake a COLD tenant.
Every answer is projected to names, counts and flags (the manifest's `safeguards.metadataOnly`), and a result past the row or byte budget is refused, never cut.

## Measured against a live server

The live checks run by hand against the servers `tests/fixtures/docker/README.md` describes, each `cr.weaviate.io/semitechnologies/weaviate` pinned by digest: 1.40.2 (`sha256:0083587dc01f33112e5406ce9b471df1abea480c71a0407af903929a389ae08a`), 1.38.22 (`sha256:3b114db3992b8b4a62b623112b21a3d18c589e084dd9954b87b8d2ef08c6645c`) and 1.37.4 (`sha256:fcd0d4dfe70ed38feb2c12df58f991f3437bdf34ac022d978a48844c3ac86ea0`).

- `tests/live/weaviate-live.ts` drives a built Studio over its HTTP routes: Test Connection with the viewer's key, a refused key and a closed port; on the keyed 1.40.2 server the meta and schema reads, an object list with 16-number vectors, a BM25 search and the aggregate counts; a read of a COLD tenant refused with the tenant still COLD after; a write route and a hybrid search at `alpha` 0.5 refused before anything is sent; the tree, Source, monitoring panels and health; and the same searches answering the same rows over REST on 1.40.2 and over GraphQL on 1.38.22 and 1.37.4.
- `tests/live/weaviate-mcp-read.ts` drives Studio's MCP endpoint: each metadata read answers only the manifest's columns, a COLD tenant is refused rather than woken, the root key's seed is refused at the open, every object read, search, filtered or grouped aggregate, write, user or role read and GraphQL request is refused, and the schema, aliases and tenant statuses read the same after the run.
- `tests/fixtures/1.40.2/agent-boundary/` and `data-scope/` hold what 1.40.2 servers answered requests sent raw; `tests/fixtures/README.md` says where the other captures come from.

## Security notes

- The package sends a key only to the one host and port, never over plain HTTP to a remote host (above); under `require` the key goes to a peer whose certificate is not checked.
- A Weaviate server with anonymous access on, its default, grants a request with no key every write, so it keeps no boundary of its own; the connection dialog warns about a read-only seed without a key (the manifest's `credentialWarnings`).
- Prefer the key of a database user that holds only the built-in `viewer` role, whose writes the server refuses.
- A collection may declare a vectorizer, generative or reranker module; every search that would make the server send text to one is refused before anything is sent (above).
- The server's own outbound calls, its modules and backups among them, are not made by Studio and no Studio setting governs them.
- Reading a COLD tenant's data would wake it, for a `viewer` too, so every tenant is checked HOT first.
- A server text that holds any form of the key is withheld whole (`src/server-text.ts`); a hostile endpoint can still return the key in an encoding the package does not list.
- A server text longer than 65,536 characters is left out, and a sentence that says so stands in its place.
- Studio keeps a request's text, vectors and property values included, in query history and saved queries, as it does every statement's.
- Studio's security page states how its address policy and egress service apply to this connection: https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .
