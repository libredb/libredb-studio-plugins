# Elasticsearch

The `elasticsearch` engine connects LibreDB Studio to an Elasticsearch cluster over its SQL endpoint, `POST /_sql`; the JSON query DSL, aggregation bodies and ES|QL are not used.
`@libredb/provider-elasticsearch` serves it beside the `opensearch` engine, whose document is `docs/opensearch.md`.

## Connection

The fields are `host`, `port`, `user`, `password`, `apiKeyId` and `apiKeySecret`; the port defaults to 9200.
`host` is required, and a field of the wrong type is refused by name (`src/connection.ts`).
No database and no connection string are read: a cluster has no namespace above its indices.
`apiKeyId` and `apiKeySecret` are declared secret fields.
When both halves are set, each trimmed, the credential is sent as `Authorization: ApiKey`, in preference to a user and password; with a half missing, a user is sent as Basic authentication, and with no user, no credential is sent (`src/http-transport.ts`).

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
Every mode but `disable` is https, and every one of them checks the server's certificate against the runtime's trust store and the connection's host, or the tunnel's far end when an SSH tunnel carries the connection.
The package reads no CA certificate, client certificate or key from the SSL / TLS settings.
No redirect is followed, no proxy variable is read and nothing is decompressed.

The open sends `SELECT 1`, which proves the port and the product: the SQL endpoint's path differs between the two products, and the wrong one is refused.

## What it supports

A statement is sent as written, and the package follows the engine's cursor pages as Studio asks for the rows, up to 1,000 pages.
A result that ends within its first 256 KiB or 10,000 rows is answered whole; of a larger one the cluster keeps the rest until it is asked for (`src/statement-answer.ts`).
A row of 1 MiB or more is announced to Studio before the rest of it is read, and one of more than 32 MiB is refused.
The package asks the cluster to keep what a cursor reads from for a minute after each page (`page_timeout`), since Studio may let a page wait that long; a result left for longer than that may be refused by the cluster ("No search context found").
A cluster whose `search.max_keep_alive` is shorter than a minute refuses the statement.
A result that is closed before its end releases its cursor, which stands behind a page's rows: the rest of the page is read for it, and kept nowhere.
That rest is given up at a row of 1 MiB or more, and after five seconds, for which the close waits; the cluster then lets go of the search context in its own time.
Studio writes the page as `LIMIT n`; Elasticsearch SQL has no `OFFSET`, so Studio refuses a later page before anything is sent.
Any other answer, such as a mapping, may hold at most 256 MiB.
One connection reads at most 8 results of the editor at once, and a further statement waits until one of them ended.
The tree, the panels and an agent's reads have 8 requests of their own beside them.
Bound parameters are refused.
There is no console cancel: a stop closes the client's socket, and the cluster finishes the statement it was given.
There is no explain plan view.

The tree has no container level and lists indices, aliases, data streams, ingest pipelines and index templates.
An index, alias and data stream have columns, read from the mapping with object fields and multi-fields flattened as `DESCRIBE` names them; a `flattened` field is kept in the tree but left out of generated queries, since Elasticsearch SQL cannot select it.
An ingest pipeline and an index template have a Source tab holding their JSON definition.
Monitoring offers the overview, the index list and storage; the index count and the index list leave out an index the server marks system (`src/introspect.ts`).
Table DDL is refused: a field changes by reindexing into an index whose mapping declares it.
There is no maintenance operation.

## What it refuses

There is no read-only mode: the manifest's `policy.writeReach` is `open`, and the package sends the statement the editor holds.
Elasticsearch SQL itself has no write: the endpoint refuses every write and DDL statement (see the captures below).

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads (`run_read_query`) in SQL, with the agent credential given as a user and password pair; a connection that carries an API key pair runs the agent under the key.
The boundary is the engine's: the SQL grammar holds no write.
Before any agent statement is sent, the open refuses a server that is not on the 9.1 release line, whose write refusals were captured, and one whose version cannot be read (`src/products.ts`, `src/provider.ts`).
With security on, the open also refuses a login that holds the cluster privilege `all`, reads restricted system indices, or holds any index privilege with `allow_restricted_indices`.

Each agent statement then passes a check (`src/elasticsearch-agent-index-fence.ts`) that admits only one `SELECT` reading one index expression, an `EXPLAIN` of one, or the agent's own `SYS COLUMNS` catalog read.
It refuses a comment, a quote that never closes, a character outside the ASCII set the reader knows, a subquery, `WITH`, `JOIN`, a second relation, an index name that starts with a dot, and an exclusion.
The server then resolves the one index expression for the login, and the statement is refused when it reaches an index, alias or data stream the server marks hidden or system.
A result past the row or byte budget is refused, never cut; there is no estimating plan.
The agent readings are table statistics, storage and health.

## Measured against a live server

The live checks are under `tests/live/` and none is part of the package's test run.
Each runs against a single `docker.elastic.co/elasticsearch/elasticsearch:9.1.4` node with security disabled, pinned by tag only; the package holds no compose file for it.

- `tests/live/elasticsearch-write-refusals.ts` sends 20 write and DDL statements raw to `/_sql`, among them `EXPLAIN INSERT`, `DEBUG DELETE`, `WITH ... INSERT` and `SELECT ... INTO`, and stops unless each is refused and the cluster reads back unchanged; it records each answer under `tests/fixtures/elasticsearch/9.1.4/write-refusal/`, which `tests/integration/elasticsearch-provider.test.ts` replays.
- `tests/live/elasticsearch-catalog-captures.ts` records what 9.1.4 answers each catalog read the agent composes, under `tests/fixtures/elasticsearch/9.1.4/catalog-read/`, which `tests/unit/overlay.test.ts` and the integration test replay.

The manifest's `compatibility` names Elasticsearch 9.1.4.

## Security

Every request dials through the lookup of the socket egress service Studio hands each call, so Studio's egress policy decides which addresses the connection may reach; an open handed no service dials nothing (`src/provider.ts`).
Through an SSH tunnel over https, the certificate is checked against the host the tunnel forwards to, never the local forward.
There is no refusal of a credential sent without TLS: with the mode `disable`, a password or API key crosses the network in cleartext.
A statement that reaches a hidden or system index is refused only on the agent path; the editor sends what it holds, under the login's own privileges.
