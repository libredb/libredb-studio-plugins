# Apache Spark

`@libredb/provider-spark` runs Spark SQL on an Apache Spark server over Spark Connect: gRPC, with results read as Arrow.
The Thrift JDBC server is not used, and the server must run Spark 4.1 or later, the first release that splits large results into chunks.

## Connection fields

| Label | Key | What it does |
|---|---|---|
| Host | `host` | The Spark Connect server, or a TLS proxy in front of it. Required. |
| Port | `port` | Default `15002`, Spark Connect's port. |
| Token | `password` | The server's `spark.connect.authenticate.token`, sent on every call; empty for a server without one. Printable ASCII with no space at either end. |
| Catalog | `database` | The catalog unqualified names resolve in, one name without dots; empty uses the server's default catalog. |
| Namespace | `schema` | The namespace in that catalog, as Spark SQL writes it: up to 8 parts joined by dots, a part with other characters in backticks; empty uses the catalog's current namespace. |

The manifest refuses a connection that sets `user`: every request uses one fixed Spark Connect user id, `libredb-studio`, never a Studio user's name.
An `sc://` address is read by Paste URL.
All five TLS modes are offered, and the SSH tunnel is offered; through a tunnel the certificate is checked against the far end, and an IP identity is checked through the name `spark.invalid`.
Spark Connect has no TLS of its own, so a TLS mode means a TLS proxy in front of the server.
`require` encrypts without checking the certificate, and every `verify-` mode checks it.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (the SDK's `readGrpcTlsPanel`, which `src/connection-options.ts` calls).

## What it supports

- Each request scope runs its statements in a Spark session of its own, so a temp view or a `SET` carries from one statement of a script to the next and to no one else's; a call with no scope gets a session for that statement alone.
- The tree and the panels run on a metadata session of the package's own, which never runs user text.
- Every new session is set up once with `SPARK_SESSION_CONF` (`src/constants.ts`): variable substitution off, Arrow compression off, 4 MiB result chunks and 1,000-row batches, among others.
- Results keep up to 100,000 rows and 16 MiB of decoded cost per statement; a result past either is cut, with a warning, the run is interrupted on the server, and the answer is marked as bounded; Studio writes a `LIMIT` for paging.
  A map or struct with a field named by a number counts 40 bytes more than its values, and an empty list, map or struct 8, since each takes many times that size in memory.
- Cancel interrupts the run by its tag; ending a scope releases its session.
- The tree: catalogs, then namespaces (nested namespaces included), then tables, views and functions; Source reads `SHOW CREATE TABLE`.
- The overview panel (version, application start time, table count) and health, an AnalyzePlan version read.
- Test Connection cautions when the connection sends no token and the server ran its calls, or, with a token, when the server also answers a call sent without one.

## What it refuses

- A server below Spark 4.1, by its version, and a gRPC server that does not answer Spark Connect's AnalyzePlan.
- Bound parameters, Spark SQL scripting blocks (`BEGIN ... END`), a non-breaking or other Unicode space outside a string, and an unquoted address such as `a://b`, each before anything is sent, so the statement Spark parses is the one Studio's confirmation prompt and row limit read.
- A read-only execute: Spark has no read-only mode a statement can be held to, so the manifest grants no agent execution and no MCP statement read, and the editor reaches every write.
- A result batch compressed by a codec, for example after a session `SET` of the codec to zstd.
- A command answer larger than one 16 MiB message or than the server's Arrow batch size: narrow it, for example with `LIKE` or `IN`.
- A token over a connection with no TLS to a host that is neither this machine nor tunnelled (below).
- Every panel but the overview, and an open handed no socket egress service.

## Measured against a live server

`tests/live/spark-evidence.ts` is a hand-run harness that drives `@grpc/grpc-js` against Spark servers, with no provider code, and records each exchange in `tests/fixtures/spark/<version>/`.
It dials a server only once its container runs the image pinned in `tests/live/spark-evidence-plan.ts` (`SPARK_SERVICE_IMAGES`): `apache/spark:4.2.0@sha256:fc64959c04bd87b0ac686be9aaa9008b69cdb1afc695400528279c8b01f43d89` and `apache/spark:4.1.3@sha256:bf9d035a7c32a8ca46aa58d6348182ffd7d2dff6409206ecfbb3915ff1fef211`, captured on 2026-10-13.
`tests/integration/spark-provider.test.ts` holds every capture to those pins and replays them through the package, asserting among others:

- on both versions: the connect's version read and session setup, the every-type SELECT decoded through both steps, `TIME` refused with Studio's sentence after Spark's, and the session settings read back as sent;
- on 4.2.0: a missing and a wrong token refused as authentication failures, a 100,001-row result cut by the row budget with one Interrupt, a temp view made by one statement and read by the next in one scope, `SELECT '${x}'` after `SET x=1` answering the text as written, and the next result refused after a session `SET` of the codec to zstd;
- `tests/fixtures/spark/README.md` records 2,500 rows arriving in batches of 1,000, 1,000 and 500 on both versions.

The version refusal and the nested namespace listing are BUILT cases, captures rewritten by hand, and are not measurements.

## Security notes

- The token is never sent without TLS to a host that is neither loopback (`127.0.0.0/8`, `::1`, an IPv4-mapped loopback or the name `localhost`) nor reached through an SSH tunnel; there is no opt-out.
- Every gRPC channel dials through the call's socket egress service: a refused address literal is refused when the channel opens, a name is resolved through the service's lookup and the channel dials only the addresses it answered, so Studio's address policy (the opt-in `DB_HTTP_BLOCK_PRIVATE_HOSTS` guard) covers Spark.
- No two requests share a session that runs user statements, so no Studio user sees another's `SET`, `USE` or temp view; a session the package cannot release lives until Spark's idle timeout.
- Variable substitution is off in every session, so `${...}` is never expanded and the text Spark parses is the text Studio's confirmation gate read.
- Every answer is bounded before it is decoded: 16 MiB per gRPC message, 32 MiB received per statement stream, and an Arrow stream check of framing, schema depth (64) and size (10,000 fields) and buffers that refuses compressed batches; while decoding, by the 100,000-row and 16 MiB budget.
