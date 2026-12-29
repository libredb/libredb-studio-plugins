# rqlite

`@libredb/provider-rqlite` runs SQL on rqlite over its HTTP interface, port 4001, and shows its tables, views, indexes and triggers.
The package has been run against rqlite 8.43.4, 9.4.5 and 10.11.1, as one node and as a cluster of three.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One node, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, default `4001`. The Raft port 4002 is not used. |
| `user`, `password` | A user of the node's `-auth` file. Both empty only for a node that asks for none. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

Any node of a cluster will do: one that is not the leader passes the request on.
The package keeps to the node of its connection and does not look for another one when that is gone.
A node asks for TLS where it was started with `-http-cert` and `-http-key`, and for a client certificate where it was started with `-http-verify-client`.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
A node holds one database, so there is no field for one.

A user needs these permissions:

| Permission | What needs it |
|---|---|
| `query` | Everything: the connection itself, each read, the tree and the sizes. |
| `execute` | A write and `REINDEX`. |
| `status` | The leader, the nodes, the log and the time a node has been up, in the overview and in Test Connection. |

## What it supports

- The tree: tables, virtual tables, views, indexes and triggers, with columns, keys, indexes and foreign keys.
  The tables a virtual table keeps for itself are not shown.
- A source: the statement that made the object, as SQLite keeps it.
- Pages, "Load more", the plan of a `SELECT`, and Cancel.
  Each page is a read of its own, so "Load more" can pass over or repeat a row where the table changes in between.
- Health, an overview, and the 500 largest tables with the bytes of their pages.
  The sizes come from SQLite's `dbstat`, which reads every page, so this panel reads the whole database.
  No number of rows is shown.
- `REINDEX`, for one table or all, and SQLite's integrity check.

`VACUUM` and `ANALYZE` are statements of the editor and have no button: each goes through the log and runs on every node.
Agent mode and MCP are closed.

## Statements

The editor sends one statement at a time.
A text that holds a second statement is refused before it is sent.
The statement is sent alone, without the comments and semicolons around it, because SQLite names an unnamed column after the text up to its end.

- A read is sent with the level `weak`: the leader answers it, so it sees every write that came before it.
- A write goes through the log of the cluster, and its answer comes once a majority of the nodes has it.
  A text whose first words do not say that it writes is sent as a read, and the node refuses it if it is none.
- The number of changed rows is told for `INSERT`, `UPDATE`, `DELETE` and `REPLACE`.
- `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and `RELEASE` are refused: rqlite keeps no transaction open for a client.
  Every statement is one of its own and is carried out whole or not at all, except where SQLite is told otherwise: `INSERT OR FAIL` keeps the rows before the fault.
- A temporary object, `ATTACH`, `DETACH` and `VACUUM INTO` are refused: they would act on one node and not on this connection.
- No parameters are sent: `:name`, `@name` and `$name` are refused before sending, and a `?` is refused by the node.
- `$$`, `$name$` and a byte order mark outside quotes are refused before sending.
- `EXPLAIN` is sent before a read or a change of rows.
  rqlite 8.43.4 refuses it before a change.
- Foreign keys are checked only where the node was started with `-fk`; the overview says whether they are.

### PRAGMAs

A setting made by a `PRAGMA` would belong to the node and to everyone who uses it, and not to this connection.
So the package sends only the ones on these two lists, on every connection:

- Alone or with one argument in brackets: `table_info`, `table_xinfo`, `table_list`, `index_list`, `index_info`, `index_xinfo`, `foreign_key_list`, `foreign_key_check`, `integrity_check` and `quick_check`.
- Alone: `application_id`, `collation_list`, `compile_options`, `database_list`, `encoding`, `foreign_keys`, `freelist_count`, `function_list`, `module_list`, `page_count`, `page_size`, `pragma_list`, `schema_version` and `user_version`.

`user_version` and `application_id` can also be set to a number, which is a write.
The lists hold for the table form `pragma_<name>` too.
Any other name of that form is refused wherever it stands, also as the name of a column or as a whole text in quotes.
Write such a value in two parts: `'pragma_' || 'x'`.

### Cancel and time

rqlite has no request that ends a statement.
Cancel ends a read here at once; the node may go on with it, and so may the leader behind it, until the time of the statement ends.
The node is told that time with each read and is never given longer than the statement has left.
A write that was not sent yet never is.
One that was sent is carried out whoever waits for it, so Cancel waits up to 5 seconds for its answer and then says what is known: that it was carried out, what SQLite refused, or that it may have been carried out.
The same holds at the end of a statement's time and where a connection breaks.
No request is ever sent twice, so a statement that is told as open is to be looked up before it is run again.
While a cluster has no leader nothing runs, and the message says so.

## What the values mean

- A date is rewritten by rqlite: a value of a column declared `DATE`, `DATETIME` or `TIMESTAMP` arrives as `2026-12-29T00:00:00Z`, whatever form is stored.
  A text it cannot read as a date arrives as `0001-01-01T00:00:00Z`, and a number as the time it counts from 1970.
  `CAST(column AS TEXT)` shows what is stored, and a result with such a column says so.
  Take care where such a column is part of a key: an edit of a row finds it by the value that is shown.
- A column declared `BOOLEAN` arrives as `true` or `false`; a stored `2` is `true` too.
- `1.0` arrives as `1`: the JSON of rqlite does not tell them apart.
  `typeof(column)` does.
- An `INTEGER` keeps every digit.
- A blob arrives as its bytes where the column is declared `BLOB`.
  In an expression, and in a column declared `TEXT` or without a type, it arrives as text, with every byte that is no character replaced, and the result does not say so: use `hex()`.
- An infinite number is shown as `Infinity` by rqlite 10.11.1, and refused by 9.4.5 and 8.43.4.
  Those two also refuse a whole read that holds a date past the year 9999.

## Read-only connections

With Read-only on, the package sends only a statement whose own words say that it reads, and only to the route of rqlite that refuses a write.
Before that it refuses a text that calls a function that acts on the node, such as `load_extension`, or that names a function or a module this package does not know, as one of a loaded extension.
Such a name counts anywhere in the text, also as the name of a column.
It looks at the text of the statement alone and not at the text of a view it reads.
Where the node does not answer which functions it has, nothing runs.

A user without the permission `execute` is refused every write by rqlite itself.
Use both where nothing may be changed: the permission holds for every client, and Read-only here is decided before a statement is sent.

## Limits

- A result is read whole, since rqlite has no cursor: at most 16 MiB, 500,000 rows and 2,000,000 values, each byte of a blob one of them.
  Use a `LIMIT` for more than that.
- A name or a text stands in the statement itself, and the package takes a statement of up to 1 MiB.
- Columns are read for the first 5,000 tables or views at once, within 16 MiB and 30 seconds.
  A view whose table is gone is listed, and left out where columns are read for all.
- A text of the server that is longer than 65,536 characters is not quoted in a message, and one longer than 2,000 is cut.
- A request of the tree or a panel may take 30 seconds.
- 6 reads and 2 writes are open at once; a further one waits within its own time.

## Measured against live servers

`bun run live:rqlite` starts the images the manifest names as tested, one after the other, and checks the built bundle under Bun and under Node.js: every kind of value, each permission, TLS with a client certificate, each PRAGMA that is not sent, 1,500 texts put together at random, and each order in which a statement can be stopped, by what the node holds afterwards.
With `--large` it reads 300,000 rows and 10,000 tables, and with `--cluster` it runs a cluster of three nodes, whose leader is stopped while writes run through another node.
Its `--capture` option writes the answers the tests replay.
Not measured: a node that does not vote, and rqlite behind a load balancer.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- No text of a statement is written to a log by the package.
