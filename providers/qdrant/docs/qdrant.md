# Qdrant

`@libredb/provider-qdrant` connects LibreDB Studio to a Qdrant server over its REST API, with an HTTP client of its own (`src/rest-client.ts`) over the SDK's text transport and no run-time dependency.
It reads only: every request it can send is one of 17 read routes, and it has no object edit, maintenance operation or transaction.

## Connection fields

| Label | Key | What it does |
|---|---|---|
| Host | `host` | The server's name or address; a pasted `http://` or `https://` address is split into Host and Port. |
| Port | `port` | The REST port, 6333 by default. The gRPC port 6334 and the cluster port 6335 are never dialled. |
| API key or JWT | `password` | Sent as the `api-key` header on every request, never in a URL. Empty sends no key. |

Qdrant has no user name, so a connection that names a `user` is refused before anything is sent (the manifest's `connection.refused`).
The SSL modes are `disable` (plain HTTP), `require` (TLS without verifying the certificate), `verify-system`, `verify-ca` and `verify-full` (`src/connection-options.ts`); a client certificate and key are sent when the panel holds them.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
An SSH tunnel is offered: the package dials the tunnel's local end, and checks the certificate and the plain-HTTP rule against the far end.
The connection dialog warns about a JWT that declares no expiry or holds manage access, and about a read-only seed with no key (the manifest's `connection.credentialWarnings`).

## What it supports

- The console runs one request per run: optional comment lines, one `METHOD /path` line with an optional query string, and for `POST` one JSON object, as Qdrant's documentation writes it.
  The 17 routes are the version, collection, exists and alias reads, the point read by id or by list, scroll, count, facet, query, query batch, query groups, and the optimization, snapshot list and cluster reads of a collection (`src/routes.ts`).
- Dense, sparse and multivector data: a point is a row of `id`, `score` where the route ranks, one column per vector in Qdrant's own encoding, then the payload's top-level keys.
  Ids above 2^53 are kept as exact digits on the way out and back.
- The tree lists collections. A collection's columns are its `id`, its vectors, its payload-index fields and the top-level keys of a 1,000-point payload sample (`src/schema.ts`, `src/sample.ts`).
- The Source tab shows `Schema` (the collection's configuration) and `State` (status, counts, aliases, snapshot list, optimizations and cluster information); no snapshot is downloaded (`src/source.ts`).
- A collection click runs a scroll of 100 points without vectors, and Generate Request writes a query over the first dense vector (`src/generators.ts`).
- Monitoring offers the overview, the Tables panel (the first 200 collections) and the index panel; health is `GET /` (`src/monitoring.ts`, `src/monitoring-reads.ts`).
- A run can be cancelled by its run id, which closes its socket.

## What it refuses

- A request that matches none of the 17 routes, and every body or filter key a route does not declare, at any depth (`src/request.ts`).
- Every inference object except a text for the local BM25 model (`qdrant/bm25` or `bm25`, with no `options`), since any other model makes the server call an inference service.
- A query vector that does not fit its collection: an unknown `using` name, a dense vector of the wrong size, or a sparse index past 32 bits.
- A key or value that a version gate holds, on a server older than that gate (`src/versions.ts`).
- A request past the console's bounds (`QDRANT_BOUNDS` in `src/routes.ts`): more than 1,000 rows, more than 10 searches in a batch, a filter over 65,536 bytes or 256 conditions, among others.
- An API key or JWT over plain HTTP, unless the host is a loopback address or `localhost`, or an SSH tunnel carries the connection (`src/plaintext.ts`).

An answer is read up to 16 MiB, a result is built up to 8 MiB with rows dropped whole past it, and a text cell is cut at 65,536 characters; a vector cell is never cut.
An answer may hold 4,194,304 values, which lists of numbers of one or two digits can pass in those bytes, and 1,000,000 lists and objects among them; an object with a member named by a number, such as `2024`, counts as ten values, and an answer past either is refused.
An answer with an integer above 2^53 may hold 500,000 lists and objects, since it is parsed twice.
A metadata route has 10 s and a point read or query 30 s of the call's deadline.
A session keeps at most four calls in flight, the process at most sixteen, with a queue of 64.

## Agent mode and MCP

Agent mode and the MCP tool `run_qdrant_read` read metadata only, in the `qdrantapi` language: the version, collection, exists, alias and cluster reads, and a count whose body is `exact` alone (`src/metadata-request.ts`).
A point read, scroll, facet, query, optimization or snapshot list, and a count with a `filter` or `shard_key`, are refused before anything is sent.
A connection with no key is refused, and at the open and before every request the server must refuse an empty alias update and an empty point delete on every collection the key lists, at most 32 (`src/metadata-read.ts`), so the API key, a JWT with manage or write access and any key on a server with no key configured are refused.
A key shaped as a JWT is admitted only when its claims read access `r`, globally or on each collection it names.
Every answer is projected to names, counts and flags (the manifest's `safeguards.metadataOnly`), and a result past the row or byte budget is refused, never cut.

## Measured against a live server

The live checks run by hand against Qdrant 1.19.1, `ghcr.io/qdrant/qdrant/qdrant:v1.19.1` pinned by digest `sha256:808d42530f48a2b88abe960165ffe81e9ec71f505d72e6404145444e0e085822`, the servers `tests/fixtures/docker/README.md` describes.

- `tests/live/qdrant-live.ts` drives a built Studio over its HTTP routes: Test Connection with the read-only key, the API key, a refused key and a closed port; each of the 17 routes on the seeded collections; ids above 2^53; every dense, sparse and multivector cell compared as 32-bit floats; a write route and a query naming a remote model refused before anything is sent, with every collection's exact count unchanged; the tree, Source, monitoring panels and health; one-way TLS by the CA, mutual TLS with a client certificate, and the TLS server refused without the CA.
- `tests/live/qdrant-mcp-read.ts` drives Studio's MCP endpoint: each metadata read answers only the manifest's columns, a point read, scroll, query and write are refused, the API key's seed and a writing JWT's seed are refused at the open, and a JWT scoped to one collection reads that collection alone.
- `tests/live/qdrant-evidence.ts`, `tests/live/qdrant-surface-evidence.ts` and `tests/live/vector-evidence.ts` record the captures under `tests/fixtures/` that the unit and integration tests replay, including `tests/fixtures/qdrant/1.19.1/agent-boundary/` and `mcp-scope/`.

## Security notes

- The package sends a key only to the one host and port, never over plain HTTP to a remote host (above); under `require` the key goes to a peer whose certificate is not checked.
- A Qdrant server without `service.api_key`, its default, accepts any key or none, so it keeps no boundary of its own; the connection dialog says so for a read-only seed without a key.
- The package never writes whatever the key may do, but a server-side boundary exists only when the key itself is read-only on the server; prefer the read-only key or a JWT scoped to the collections needed, with an expiry.
- Every inference input but local BM25 is refused, so the console cannot make the server send a text, the caller's identity or a header ending in `-api-key` to an inference service.
- The server's own outbound calls, its inference calls and snapshot recovery among them, are not made by Studio and no Studio setting governs them.
- The package never downloads a snapshot and never reads `/telemetry`, `/metrics` or the debugging routes.
- A server text that holds any form of the key or the JWT is withheld whole (`src/server-text.ts`); a hostile endpoint can still return the key in an encoding the package does not list.
- A server text longer than 65,536 characters is left out, and a sentence that says so stands in its place.
- A stopped run closes its socket, but the server runs a query until its own timeout, and an exact count runs until it completes.
- Studio keeps a request's text, vectors and payloads included, in query history and saved queries, as it does every statement's.
- Studio's security page states how its address policy and egress service apply to this connection: https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .
