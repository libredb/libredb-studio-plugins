# OpenSearch

The `opensearch` engine connects LibreDB Studio to an OpenSearch cluster over its SQL plugin's endpoint, `POST /_plugins/_sql`; the JSON query DSL, aggregation bodies and PPL are not used.
`@libredb/provider-elasticsearch` serves it beside the `elasticsearch` engine, whose document is `docs/elasticsearch.md`.

## Connection

The fields are `host`, `port`, `user` and `password`; the port defaults to 9200.
`host` is required, and a field of the wrong type is refused by name (`src/connection.ts`).
No database and no connection string are read: a cluster has no namespace above its indices.
A user is sent as Basic authentication, and with no user, no credential is sent (`src/http-transport.ts`).
The manifest refuses `apiKeyId` and `apiKeySecret`: no test has measured whether OpenSearch's security plugin accepts `Authorization: ApiKey`, so the pair is refused rather than sent another way.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
Every mode but `disable` is https, and every one of them checks the server's certificate against the runtime's trust store and the connection's host, or the tunnel's far end when an SSH tunnel carries the connection.
The package reads no CA certificate, client certificate or key from the SSL / TLS settings.
No redirect is followed, no proxy variable is read and nothing is decompressed.

The open sends `SELECT 1`, which proves the port and the product: the SQL endpoint's path differs between the two products, and the wrong one is refused.

## What it supports

A statement is sent as written, and the package follows the engine's cursor pages as Studio asks for the rows, up to 1,000 pages.
A result that ends within its first 256 KiB or 10,000 rows is answered whole; of a larger one the cluster keeps the rest until it is asked for (`src/statement-answer.ts`).
A row of 1 MiB or more is announced to Studio before the rest of it is read, and one of more than 32 MiB is refused.
A result that is closed before its end releases its cursor, which stands behind a page's rows: the rest of the page is read for it, and kept nowhere.
That rest is given up at a row of 1 MiB or more, and after five seconds, for which the close waits; the cluster then lets go of the search context in its own time.
Studio writes the page as `LIMIT n OFFSET m`.
In OpenSearch SQL a double-quoted name is a string literal, so Studio quotes a name in backticks.
Any other answer, such as a mapping, may hold at most 256 MiB.
One connection reads at most 8 results of the editor at once, and a further statement waits until one of them ended.
The tree, the panels and an agent's reads have 8 requests of their own beside them.
Bound parameters are refused.
There is no console cancel: a stop closes the client's socket, and the cluster finishes the statement it was given.
There is no explain plan view.

The tree has no container level and lists indices, aliases, data streams, ingest pipelines and index templates.
An index, alias and data stream have columns, read from the mapping; a `flat_object`, `unsigned_long` or `version` field is kept in the tree but left out of generated queries, since OpenSearch SQL cannot select it (`src/products.ts`).
An ingest pipeline and an index template have a Source tab holding their JSON definition.
Monitoring offers the overview, the index list and storage; the index count and the index list leave out an index the server marks system (`src/introspect.ts`).
Table DDL is refused: a field changes by reindexing into an index whose mapping declares it.
There is no maintenance operation.

## What it refuses

There is no read-only mode: the manifest's `policy.writeReach` is `open`, and the package sends the statement the editor holds.
OpenSearch SQL refuses every write and DDL statement but `DELETE`, which a cluster setting turns on in 2.x (`plugins.sql.delete.enabled`, off by default).

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads (`run_read_query`) in SQL, with the agent credential given as a user and password pair.
The boundary is the engine's: the SQL plugin refuses every write.
Before any agent statement is sent, the open (`src/provider.ts`) proves `DELETE` off twice: the setting must not read true, and a `DELETE` on a name no index holds must be refused.
It then reads the plugin's result limit, `plugins.query.size_limit`, past which the engine cuts an answer without saying so, and refuses a server on which it cannot be read.
It refuses a server that is not on the 3.8 release line, whose write refusals were captured, and one whose version cannot be read.
With security on, it refuses a login the security plugin lets call its REST API, or whose delete by query or index close on a fresh index name passes the plugin's permission check.

Each agent statement then passes a check (`src/opensearch-agent-index-fence.ts`) that admits only one `SELECT` reading one index expression, or the agent's own `DESCRIBE TABLES LIKE '<table>'` catalog read.
It refuses a comment (`--`, `/*` or `#`), a backslash, a `;`, a double quote, a quote that never closes, a character outside the ASCII set the reader knows, a subquery, `WITH`, `JOIN`, a second relation, an index name that starts with a dot, and an exclusion.
The server then resolves the one index expression for the login, both as the index resolution does and as the SQL plugin does, and the statement is refused when it reaches a hidden index, an index or data stream whose name starts with a dot, or an index of a bundled plugin's family, such as `top_queries-`.
The result limit is read again before every agent statement, and an answer that reaches it is refused; a result past the row or byte budget is refused, never cut; there is no estimating plan.
The agent readings are table statistics, storage and health.

## Measured against a live server

The live checks are under `tests/live/` and none is part of the package's test run.
Each runs against a single node with security disabled, pinned by tag only; the package holds no compose file for it.

- `tests/live/opensearch-write-refusals.ts` sends 22 write and DDL statements raw to the SQL route of `opensearchproject/opensearch:3.8.0` and `opensearchproject/opensearch:2.19.4`, and stops unless no write answers 200 and the cluster reads back unchanged; it then turns the `DELETE` setting on and records the answers.
  The captures under `tests/fixtures/opensearch/3.8.0/` and `tests/fixtures/opensearch/2.19.4/` hold the result: 3.8.0 no longer recognizes the setting and refuses every `DELETE`, while on 2.19.4, with the setting on, a `DELETE` removes documents.
  `tests/integration/opensearch-provider.test.ts` replays them.
- `tests/live/opensearch-catalog-captures.ts` records what 3.8.0 answers each catalog read the agent composes, under `tests/fixtures/opensearch/3.8.0/catalog-read/`, which `tests/unit/overlay.test.ts` and the integration test replay.

The manifest's `compatibility` names OpenSearch 3.8.0; 2.19.4 is not admitted for the agent, since its catalog commands answer a wildcard's columns under the wildcard rather than under each table.

## Security

Every request dials through the lookup of the socket egress service Studio hands each call, so Studio's egress policy decides which addresses the connection may reach; an open handed no service dials nothing (`src/provider.ts`).
Through an SSH tunnel over https, the certificate is checked against the host the tunnel forwards to, never the local forward.
There is no refusal of a credential sent without TLS: with the mode `disable`, a password crosses the network in cleartext.
A statement that reaches a hidden, dot-led or plugin index is refused only on the agent path; the editor sends what it holds, under the login's own privileges.
