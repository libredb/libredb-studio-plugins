# Presto

`@libredb/provider-trino` connects to a Presto coordinator (`prestodb/presto`) over its client REST protocol (`/v1/statement` and `/v1/query`), through the SDK's text transport.
The JDBC driver is not used.
Presto and [Trino](trino.md) share this package and are two connection types.
A connection of one type to a server of the other is refused at the open, with a sentence that names the type to choose.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The coordinator's host; a connection with none dials `localhost`. |
| `port` | Default `8080`. |
| `user` | Sent as the Presto user; a connection with none is sent as `libredb`. |
| `password` | Sent as HTTP Basic on every request, and only with TLS on. |
| `database` | Labelled Catalog Name: the catalog the session opens, such as `tpch`; a default for unqualified names, not a boundary. |
| `schema` | The default schema in that catalog. |

Every TLS mode but `disable` makes the connection HTTPS, with the certificate checked against the host, or through an SSH tunnel against the far end it forwards to.
A certificate of a private authority is trusted through the runtime, with `NODE_EXTRA_CA_CERTS`; a CA certificate set under SSL / TLS is not read.
The SSH tunnel is offered.
The open sends `SELECT 1`, reads the server's version, then lists the catalogs and cautions (`pinned-catalog-missing`) when the pinned catalog is not among them; the connection still opens.

## What it supports

- The editor's execute, sent as written, with a trailing semicolon cut.
  Studio writes the page as `OFFSET m LIMIT n`.
  Presto reads `OFFSET` only where its session property `offset_clause_enabled` is on, so the package turns it on for a statement whose text holds the word.
- A large result is read from the coordinator as Studio asks for its rows, in the way [docs/trino.md](trino.md) describes, with the same bounds.
  Presto writes an array, a map or a row inside another as a text in its text, so one that is shown as the server's text has them that way.
- An array, a map and a row are shown as values with their parts, at any depth; an integer past 2^53 and a decimal keep every digit.
- Cancel terminates the statement on the cluster by its query id, once the cluster has taken the statement up, and waits up to 5 seconds for that.
  A statement whose first link was not asked for yet never runs.
  A run whose caller goes away, or whose deadline passes, is ended the same way.
  A cancel is answered as done only where the cluster had the statement and the coordinator took the termination, or where the cluster was never asked to run it.
  A write that is cancelled may have been carried out all the same, so look before you run it again.
- The tree: catalogs, then schemas, then tables and views, with their columns.
  A materialized view stands under Tables, since Presto lists it as a table, and its Source shows its own `CREATE MATERIALIZED VIEW`.
  Functions are not in the tree: the server lists those of all catalogs together.
- Source shows a definition as the server prints it.
- A view's definition can be edited through Studio's plan and apply where the server prints whose rights the view runs with, `SECURITY DEFINER` or `SECURITY INVOKER`: 0.300 prints it and 0.287 does not.
  The apply reads the view again and refuses to write over one that moved since the plan.
  A view that says `SECURITY DEFINER` runs as the connection's user once it is replaced, so the plan names the owner it had where that is another user, and an owner that cannot be read, or that changed since the plan, refuses the edit.
  The text has to name the same view and to state `SECURITY`, and it is applied with no default catalog and schema, so a table in it is written with all three names.
- Explain draws the plan of the server with the rows it expects of each step where it states them.
  The plan states no cost.
- Maintenance has one operation, Terminate Query, which calls `system.runtime.kill_query` with the query id the sessions panel shows.
- Monitoring: the overview, performance, slow queries, sessions, tables and storage panels; there is no index panel, since Presto declares no keys or indexes.
  The tables panel asks `SHOW STATS` of tables alone, since the server answers it for no view.

## Read-only connections

A connection set to read-only is held twice.

- The package sends only a statement that begins with `SELECT`, `WITH`, `TABLE`, `VALUES`, `SHOW`, `DESCRIBE`, `DESC` or `EXPLAIN` and calls no table function.
  Every other statement, Terminate Query and the edit of a view are refused before anything is sent.
- What it sends runs in a read-only transaction of the server, which is rolled back once the statement has ended, failed or been cancelled.
  Where the server does not confirm the rollback within 5 seconds, the rows are answered with a warning that says so.

A function that an operator added to the server is not known to this check: a `SELECT` that calls one is sent, and what the function does is the operator's to decide.

## What it refuses

- A password over plain HTTP, before any request.
- A link the coordinator hands back (`nextUri`) that is not http or https, or that is on another origin than the connection's.
- An agent session: agent mode and MCP's data tools are closed for Presto.
- A row of more than 32 MiB, and the other bounds of a result that [docs/trino.md](trino.md) lists.
- Every maintenance operation but `kill`, and a kill with no query id.
- An open handed no socket egress service.

## Measured against a live server

`bun run live:presto` (`tests/live/presto-live.ts`) starts 0.300 and then 0.287 in a container of 3 GB, each by the digest the manifest states, and drives the served package.
It checks both wrong types at the open, the tree, the sources, a value of every family of types, a page of 500 of a million rows, a table of 1,500,000 rows read to its end, a cancel, a plan, every panel, Terminate Query, the edit of a view and, on 0.300, the edit of another user's.
On a read-only connection it sends 23 forms of a write, each of which the package refuses, then sends each past the package's check into the server's read-only transaction, and compares the catalog before and after.
It also compares the names `SHOW FUNCTIONS` lists with `tests/fixtures/presto`, whose lists were read through for a function that writes.
CI runs it on 0.300 in the "Trino live checks" job of `.github/workflows/live-checks.yml`, under Bun and under Node.

## Security notes

- Every request dials through the call's socket egress service, which resolves the host, so Studio's address policy (the opt-in `DB_HTTP_BLOCK_PRIVATE_HOSTS` guard) covers Presto; the transport follows no redirect.
- A `nextUri` on another scheme, host or port than the connection's is refused before any request is sent to it.
- Over https through an SSH tunnel, the certificate is checked against the host the tunnel forwards to.
