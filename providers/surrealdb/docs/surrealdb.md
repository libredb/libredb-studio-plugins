# SurrealDB

`@libredb/provider-surrealdb` runs SurrealQL on SurrealDB over the gRPC service of the server's one port, 8000, and shows its namespaces, databases, tables and functions.
The package has been run against SurrealDB 3.3.5 and 4.1.5.
A server before 3.3 has no such service and is refused by name.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | The server's one port, default `8000`. |
| `signIn` | Where the user is defined: `root`, `namespace`, `database`, or `token` for a token. |
| `user`, `password` | The user and the password, or the token in `password` with `user` empty. |
| `database` | The namespace a text runs in that names none, "Namespace" in the dialog. |
| `schema` | The database in it, "Database" in the dialog. |
| `allowInsecureAuth` | Sends the password or token without TLS to a host that is not this machine. |

- A user of a namespace needs `database`, and a user of a database needs both.
- A token that names a namespace, or a namespace and a database, is held to them, and the two fields may stay empty.
  A user of a record access method signs in with a token as well.
- The names travel in the headers of a request, so they are printable ASCII.
- A user name holds no colon.
- The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`; a client certificate may be set under SSL / TLS.
  The last three check that the certificate is for `host`.
- A password or token goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
- A proxy in front of the server has to pass gRPC, which is HTTP/2, to it.

Every request signs in and names its place, so a connection keeps no state on the server.
The server checks a password against its hash with every request, which costs it processor time; a token costs it less.

## What it supports

- The tree: namespaces, their databases, and the tables, relation tables, views and functions of each, at most 10,000 tables and 10,000 functions of a database.
- The fields, indexes and record links of a table.
- A source: the statement the server writes for a table, a view or a function, and those of a table's fields, indexes and events.
- Texts of one or several statements, pages, "Load more" and Cancel.
- Health and an overview.
  The figures of the server itself are for a root user.

A record link is a field of the type `record<table>`, and is shown as a foreign key.
The server holds a link to its table only where the definition says so.

Agent mode and MCP are closed, and there is no list of sessions or of slow statements, since SurrealQL has none to read.

### The fields of a table

A table without a schema may have fields nobody defined.
Opening such a table, or a view, reads its first 100 records, at most 4 MiB in at most 5 seconds, and shows the fields they have beside the defined ones, each with the kinds of value that were seen.
A record is read with the computed fields and the permissions of its table, which may call a function on each read, whoever reads.
So no record is read here where a computed field holds something that would be refused on a read-only connection, and for a user below the root level neither where the permission to select the table or one of its fields does.

## Statements

A text is sent as it was typed, up to 1 MiB.
One statement answers its rows while they come; several answer a result each, in their order, but for the ones that answered `NONE`.

- A record is a row and its members are the columns, `id` first.
  A value that is no record stands in the column `value`.
- An error names its statement, and a text the server cannot read has the place of the fault marked.
- A record above 4 MiB needs a larger `SURREAL_GRPC_MAX_MESSAGE_SIZE` on the server, or fewer fields in the statement; the package takes messages up to 32 MiB.
- Of several statements each answers the rows of one page, 200 results and 16 MiB together.
  Studio 2.8.0 shows the first of them, and a notice says how many there were.
- Statements that change or remove something, a defined function, and a function that writes, reaches another server or runs a text ask for confirmation in Studio.
  So does a text the package cannot read for certain.

### USE

A `USE NS ... DB ...;` in front of a text names where the text runs.
The package takes it out and sends the names beside the text, so it creates nothing; `DEFINE NAMESPACE` and `DEFINE DATABASE` create one.
A `USE` with `NS` alone leaves the text without a database.
A `USE` further in, or alone, is sent as typed on a connection that may write, and refused on a read-only one.
A user or a token that is held to a namespace or a database names no other.

### Pages

The text of a page is the text as typed: the package passes over the rows before the page and ends the call once the page is full.
So a later page runs the text again, and records written in between move the pages.
Records without an `ORDER BY` may come in another order the next time.

A text that is not known to be a read is read to its end, whatever the page holds, so that all of it is carried out, and its answer is shown only then.

### Cancel and time

A statement ends on the server when its call ends, a write too.
A write that is stopped leaves nothing of its own statement or transaction; a statement of the same text that had finished by then keeps what it wrote.
Look at the data before you run such a text again.
A write whose answer was lost says that it may have been carried out; no text is sent a second time.
The time of a statement is what Studio waits for, or the connection's statement timeout where that is shorter, and it ends a statement in the same way.

## What the values mean

- An `int` keeps every digit.
- A `decimal`, and an unsigned number beyond an `int`, is shown as its digits.
- A `datetime` is shown in UTC with every digit it has, and a `duration` as SurrealQL writes it.
- From 4.0 on a `date` and a `timestamp` are shown as a `datetime`, a `time` as a `duration` since midnight, and an `interval` and a `bigdecimal` as text.
- A record id, a range and a regular expression are shown as SurrealQL writes them, so they can be pasted into a text.
- A geometry is shown as GeoJSON, a set as a list, and bytes as bytes.
- A member that is `NONE` is not there, and one that is `NULL` is null.
  `NONE` inside a list shows as null.

## Read-only connections

With Read-only on, the package reads the whole text first and sends it only where it knows every word and every function of it as part of a read.

- A text with a statement that writes, defines or ends something is refused, wherever in the text it stands.
- A function somebody defined, such as `fn::name`, a module, a model, and JavaScript are refused, since the text does not say what they do.
- A function or a method the package does not know is refused, as a newer SurrealDB may have.
  The lists are those of 3.3.5, 4.0.2 and 4.1.5.
- A parameter that is an item of a `FETCH` or an `OMIT` is refused: write the names of the fields in the text instead.
- A field that is named like a statement, such as `delete`, is written in backticks.
- A text with a comment, a quote or a regular expression whose end is not certain is refused.

From SurrealDB 4.0 on such a text also runs inside `BEGIN READ ONLY`, and the server refuses a write to the database in it.
A computed field and a permission may call a function on each read, and an analyzer on each search and in `search::analyze`, whoever reads and however; what they call is not in the text, and so not looked at.

A user with the role `VIEWER` is a second hold, on every version, since the server then refuses writes from every client that signs in with it:

```surql
DEFINE USER reader ON ROOT PASSWORD '...' ROLES VIEWER;
```

`ON NAMESPACE` or `ON DATABASE` narrows it further.
Test Connection says where a read-only connection is signed in as a user who may write.

## Limits

- A result has 10,000 columns, and a value is nested 100 levels deep.
- One message of an answer may hold 32 MiB, and 2,500,000 fields and values.
- An answer to the tree, a source or a panel may hold 16 MiB, and those to one call 32 MiB together.
- Columns are read for the first 200 objects of a kind at once, or for those whose answers stay within these 32 MiB.
- A text of the server that is longer than 64 KiB is not quoted in a message, and one longer than 2,000 characters is cut.
- A request of the tree or a panel may take 30 seconds.

## Measured against live servers

`bun run live:surrealdb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js.
It runs some 260 texts on a read-only connection and compares everything the server holds before and after, with the server's own read-only transaction and without it.
It reads 1,000,000 records and a record above 4 MiB, and stops five kinds of statements in each order in which they can be stopped, by what the server does and holds afterwards.
It connects over TLS with a certificate of its own.
Its `--capture` option writes the answers the tests replay.
The functions of 4.0.2 were read from its source, and that version was not run.
Not measured: SurrealDB Cloud, a cluster, and a storage engine other than memory.

## Security notes

- The password or token is sent with each request, so it needs TLS outside this machine.
- It and the header made of it are kept out of every message, also where a server repeats them.
- The package makes two calls of the server's gRPC service, `GetCapabilities` and `Query`.
- No text of a statement is written to a log by the package.
