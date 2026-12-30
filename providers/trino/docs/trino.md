# Trino

`@libredb/provider-trino` connects to a Trino coordinator over Trino's client REST protocol (`/v1/statement` and `/v1/query`), through the SDK's text transport.
The JDBC driver is not used.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The coordinator's host; a connection with none dials `localhost`. |
| `port` | Default `8080`. |
| `user` | Sent as the Trino user; a connection with none is sent as `libredb`. |
| `password` | Sent as HTTP Basic on every request, and only with TLS on. |
| `database` | Labelled Catalog Name: the catalog the session opens, such as `tpch`; a default for unqualified names, not a boundary. |
| `schema` | The default schema in that catalog. |

Every TLS mode but `disable` makes the connection HTTPS, with the certificate checked against the host, or through an SSH tunnel against the far end it forwards to.
The SSH tunnel is offered.
The open sends `SELECT 1`, then lists the catalogs and cautions (`pinned-catalog-missing`) when the pinned catalog is not among them; the connection still opens.

## What it supports

- The editor's execute, sent as written; Studio writes the page as `OFFSET m LIMIT n`, the only order Trino accepts, and a trailing semicolon is cut.
- A large result is read from the coordinator as Studio asks for its rows, a part of a response at a time, while the cluster waits with the rest.
  The answer comes with the first 256 KiB of rows, and a result that ends before them is answered whole.
  A row that is large by itself is announced to Studio once 1 MiB of it came, and the rest of it is read when Studio asks for it, so Studio makes room for it first.
  Where its arrays, maps and rows take 1 MiB or more together and have more than 250,000 items, they are shown as the text the server wrote, and the result says in which columns: parsed, they could take many times the size of that text.
  Once the page is full the statement is ended on the cluster, so the row count of the whole result is then not known.
  A session that closes ends such statements too.
  A session has up to 16 results that are read or wait to be read, each from its first page to its last; a statement after them is submitted once one of them has ended, and never where the session closes first.
- That holds for a statement that only reads: one that begins with `SELECT`, `WITH`, `TABLE`, `VALUES`, `SHOW`, `DESCRIBE` or `DESC` and calls no table function, `TABLE(...)`, since such a function may hand its text to a catalog's source and write there.
  Every other statement, and one whose text holds a `$$`, is read to its end, and its rows past the page are dropped.
  A view may call such a function, which the text of a statement on the view does not tell, so that statement is ended with a full page all the same.
- A write reaches whatever the catalog's connector allows; the connector's own refusal is shown as it came.
- `SET SESSION`, `RESET SESSION`, `USE`, `PREPARE` and `DEALLOCATE` succeed with a warning that they do not affect the next statement, since each statement is sent on its own.
- Cancel terminates the statement on the cluster by its query id, once the cluster has taken the statement up, and waits up to 5 seconds for that.
  A statement whose first link was not asked for yet never runs.
  A run whose caller goes away, or whose deadline passes, is ended the same way.
  A cancel is answered as done only where the cluster had the statement and the coordinator took the termination, or where the cluster was never asked to run it.
  A write that is cancelled may have been carried out all the same, so look before you run it again.
- The tree: catalogs, then schemas, then tables, views, materialized views and functions; Source shows a definition, and a catalog function's definition can be edited through Studio's plan and apply, the apply refusing to write over a definition that moved since the plan read it.
  Where Trino places the fault of an apply that it refuses, the refusal states that place as a line and a column of the edited text, the column converted from the characters Trino counts to UTF-16 code units.
  For a text that ends too early Trino gives a place past its last character, and the refusal then says that the place is outside the text, with no line and no column.
  An edit makes the connection's user the owner of the function.
  A function that is not marked `SECURITY INVOKER` then runs with that user's rights, for everybody who calls it.
  Trino does not tell whose the function was, so the plan does not say so: edit it with the account that owns it.
- Maintenance has one operation, Terminate Query, which calls `system.runtime.kill_query` with the query id the sessions panel shows.
- Monitoring: the overview, performance, slow queries, sessions, tables and storage panels; there is no index panel, since Trino declares no keys or indexes.
- Agent mode runs statements under the boundary described below; MCP exposes the metadata tools only, since the manifest grants no MCP statement read.

## What it refuses

- A password over plain HTTP, before any request, since the coordinator itself refuses it with HTTP 401 even with authentication off.
- A link the coordinator hands back (`nextUri`) that is not http or https, or that is on another origin than the connection's.
- A row of more than 32 MiB as Trino sends it: the refusal names what to select instead, and the statement is ended on the cluster.
- More than 32 MiB of rows for one of Studio's own reads, such as the tree or a panel, and more than 8 MiB in one response beside its rows.
- A statement still open past 5,000 pages.
- The rest of a result whose rows waited too long: the coordinator ends a statement its client has not asked about for five minutes (`query.client.timeout`), and it, or a proxy in front of it, may close a connection that nobody reads.
  The statement then has to be run again.
- The rest of a result whose statement the coordinator does not know any more (HTTP 404), as after its restart: the statement has to be run again.
- Every maintenance operation but `kill`, and a kill with no query id.
- On the agent path: a session not opened under the agent read-only profile, the estimate-plan mode, a connection that pins the `system` catalog, and any statement that is not one SELECT (a WITH before it is fine), that names the `system` catalog, that holds a `$$` run, that goes on after its semicolon, or that ends inside a comment, a string or a quoted name.
- An agent result past the row or byte budget, or past the call's deadline: it is refused and cancelled on the cluster, never cut.
- An open handed no socket egress service.

## Measured against a live server

`bun run live:large-result` (`tests/live/trino-large-result-live.ts`) starts `trinodb/trino:476` in a container of 2 GB and reads its `tpch` catalog through the served package: a page of 500 rows and one of 32 MiB of a million, a whole table read to its end, a value of 30 MiB, a row of three values of 10 MiB and a row of 40 MiB, a failure, a cancel and the close of a session while rows wait, ten results waiting at once beside a tree read, and a value of every type family.
CI runs it in the "Trino live checks" job of `.github/workflows/live-checks.yml`, under Bun and under Node.
`tests/fixtures/trino/476/agent-boundary/run.sh` re-records the agent boundary captures on `trinodb/trino:476@sha256:00125e40d063bc4816d165482f6044872b18b56026fb959d3b28ce1f96ffbbee` beside `postgres:17@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe`, under six access controls, and `tests/unit/agent-boundary.test.ts` replays those answers word for word.
The captures record that a pass-through table function wrote through PostgreSQL's dblink inside a read-only transaction under the default access control and under file rules granting the function, and that `access-control.name=read-only` refused it with PERMISSION_DENIED on every catalog, as it refused `CALL system.execute`, catalog management and a table procedure.
`tests/integration/trino-provider.test.ts` replays answers its header says were captured from a Trino 476 coordinator on 2026-08-20, and asserts that a failed statement answers HTTP 200 with the failure in the document, that `FINISHED` arrives with a `nextUri` still attached, that `SELECT 1;` and `LIMIT n OFFSET m` are syntax errors, and that cancelling an id that never existed answers 204.

## Security notes

- Every request dials through the call's socket egress service, which resolves the host, so Studio's address policy (the opt-in `DB_HTTP_BLOCK_PRIVATE_HOSTS` guard) covers Trino; the transport follows no redirect.
- A `nextUri` on another scheme, host or port than the connection's is refused before any request is sent to it.
- Over https through an SSH tunnel, the certificate is checked against the host the tunnel forwards to.
- Agent statements run only where the operator's access control is `access-control.name=read-only`, alone or beside other access controls.
  At the open of an agent session, and again before every agent statement, the package proves it from the server's own answers: a table procedure probe must be refused with the read-only access control's own words, every table function each catalog lists and the pass-through names `query` and `raw_query` must be refused PERMISSION_DENIED, and dropping a catalog with a random name must be refused PERMISSION_DENIED; no probe runs anything.
  File rules alone do not pass: under them a SECURITY DEFINER view of another user ran a pass-through write for this user.
- Each agent statement runs inside a read-only transaction that is rolled back, after the catalog list is read again and found equal to the one just proved.
  Its rows are held as text until then, and their values are made in one step at the end.
- The `system` catalog is refused on the agent path because its runtime tables let any identity read other users' query text, which is also why the manifest keeps MCP's statement read closed on Trino.
- Studio hashes Trino's session `schema` into the connection fingerprint of an approved plan, so a plan approved for one schema is not run against another.
