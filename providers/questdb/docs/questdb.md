# QuestDB

`@libredb/provider-questdb` runs SQL on QuestDB over its HTTP interface, port 9000, and shows its tables and views.
The package has been run against QuestDB 9.3.5 and 10.4.0, the open edition.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, default `9000`. The PostgreSQL port 8812 is not used. |
| `user`, `password` | The user of the HTTP interface. Both empty only for a server that asks for none. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

QuestDB has two users: `http.user` and `http.password` of `server.conf` are for this interface, `pg.user` and `pg.password` for the PostgreSQL port.
A server without `http.user` asks nobody for a password, and Test Connection says so.
The open edition has no TLS of its own, so put a proxy with TLS in front of it, or use an SSH tunnel.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
An address has no path, and a server holds one database, so there is no field for one.

## What it supports

- The tree: tables, views, materialized views and live views, at most 10,000 together, with their columns.
  A suspended table and a view that is not valid say so.
- A source: the statement that makes the object, its state as JSON, and its first 1,000 partitions.
  The statement of a table is the answer of `SHOW CREATE TABLE`; read it before you run it.
- Pages, "Load more", the plan of a statement, and Cancel.
- Health, an overview, the first 1,000 tables with their rows and sizes, and the statements that run now.

A key, a unique index and a foreign key do not exist in QuestDB, so none is shown; the upsert keys of a table are in its state.
Agent mode and MCP are closed: the open edition refuses writes only for its whole HTTP interface, not for a statement or a user.

## Statements

The editor sends one statement at a time, as it was typed, behind a comment such as `/* libredb-0123456789abcdef */` that names the run.
Cancel finds the statement on the server by it, and it is not shown under Sessions.
A text that holds a second statement behind a `;` is refused before it is sent.
Because each comment is another one, the server does not use a plan it has cached for the same text: it compiled a small `GROUP BY` again each time, in about a millisecond, measured on 9.3.5, 9.4.3, 10.0.1 and 10.4.0.

- The statement stands in the address of its request, so the access log of a proxy may keep it, with the values in it.
- QuestDB takes a statement of about 32,000 bytes, counted as they stand in the address.
  A longer one needs a larger `http.request.header.buffer.size` in `server.conf`; the package itself takes 1 MiB.
- `BEGIN`, `COMMIT` and `ROLLBACK` are accepted by the server and do nothing: a change cannot be undone.
- `INSERT` and `UPDATE` answer no number of rows.
- In a table with WAL a change shows a moment after its answer.
  An `UPDATE` of such a table and a `COPY` go on in the server after they have answered, where Cancel no longer reaches them.
- `RENAME`, `COPY`, `CANCEL`, `CHECKPOINT`, `SNAPSHOT`, `REINDEX`, `REFRESH` and `CREATE OR REPLACE` ask for confirmation in Studio, beside the statements it always asks for.
- QuestDB has rules of its own for a quote or `--` in a comment and for `$$` outside quotes.
  A text that holds one of these runs only where the server says that it is a read.

### Pages

The page is asked for beside the statement, so every form of QuestDB pages, one with a `LIMIT` of its own included.
Each page runs the statement again and skips the rows before it, so rows written in between move the pages, and a statement without an `ORDER BY` may order its rows in another way.
An `ORDER BY` over a large table is cheaper with a `LIMIT` in the text: the server then keeps only that many rows in order.

### Cancel and time

A read ends when its connection is closed.
A write does not, so Cancel ends it on the server with `CANCEL QUERY`, and says that it was cancelled only once the server has said so.
Rows a cancelled `INSERT` had stored by then stay.
Where the server does not confirm the end within 10 seconds, the message says that the statement may still run.
Where the server is busy with as many statements as it has workers, a cancel may take until one of them ends, and the message then says that the statement may still run.
A write whose answer was lost says that it may have been carried out; no statement is sent a second time.
The time of a statement is what Studio waits for, or the connection's statement timeout where that is shorter, and it ends a statement in the same way.
A write that runs while the connection is closed goes on.

### Errors

An error points to its place in the text.
Where the server's answer cannot be read, look at the casts and the functions of the statement: a value of its rows may not fit its type.
A fault in a later row is told after the rows before it.

## What the values mean

- A `LONG` keeps every digit: one that a JavaScript number cannot hold is shown as its digits.
- `DECIMAL`, `LONG256`, `UUID` and times are shown as the server writes them, times in UTC with 3, 6 or 9 digits.
- `BINARY` is not sent over HTTP and shows as null, with a notice: read it with `base64(column, 1000)`.
- `BOOLEAN`, `BYTE` and `SHORT` hold no null in QuestDB, so `false` and `0` may stand for a value that was never written.
- `NaN` and the infinities of a `DOUBLE` arrive as null.
- An array is shown with its items.
  Where the arrays of a row take 1 MiB or more together and have more than 250,000 items, the row shows them as the server's own text, and the result says in which columns: read, they could take many times the size of that text.
- The lines of a plan are shown as the server sends them.

## Read-only connections

With Read-only on, the package asks the server what a statement is, without running it, and sends it only where the answer is a read or a plan.
Before that it refuses a text that names a function that acts on the server, or a function of the server that this package does not know, as a newer QuestDB may have.
Such a name counts anywhere in the text, also as the name of a column.
It looks at the text of the statement alone: a function that a view names in its own text runs when the view is read.
Where one of these questions cannot be answered nothing runs, which is so for every QuestDB before 9.3.5.

`http.security.readonly=true` in `server.conf` makes the server refuse writes over HTTP itself.
Measured on 10.4.0, it refuses `INSERT`, `UPDATE`, `CREATE`, `ALTER`, `DROP` and `CHECKPOINT`, whoever sends them.
Use both where nothing may be changed: the setting holds for every client of the interface, and Read-only here is decided before a statement is sent.
Test Connection says where a server takes no writes.
On such a server `CANCEL QUERY` is refused too, so Cancel closes the connection, which ends a read.

## Limits

- A row may hold 16 MiB, a result 10,000 columns, and an answer 2,000,000 values at once, without those of arrays that are shown as text.
- An answer to the tree, a source or a panel may hold 16 MiB, and those to one call 32 MiB together.
- Columns are read for the first 200 objects of a kind at once, or for those whose answers stay within these 32 MiB.
- A text of the server that is longer than 64 KiB is not quoted in a message, and one longer than 2,000 characters is cut.
- A request of the tree or a panel may take 30 seconds.
- 6 requests are open at once, and 2 more that end a statement.

## Measured against live servers

`bun run live:questdb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js: every type, 100 kinds of statements on a read-only connection, a million rows, and each order in which a statement can be stopped, by what the server holds afterwards.
Its `--capture` option writes the answers the tests replay.
QuestDB 9.4.3 and 10.0.1 were asked for the forms of their answers and the names of their functions, and not run through that script.
An older QuestDB connects and runs statements with a caution; its tree answers the server's error.
Not measured: QuestDB Enterprise and QuestDB Cloud.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- No text of a statement is written to a log by the package.
