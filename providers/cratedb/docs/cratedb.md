# CrateDB

`@libredb/provider-cratedb` runs SQL on CrateDB over its HTTP interface, port 4200, and shows its schemas with their tables, views and foreign tables.
It has been run against CrateDB 5.10.16 and 6.5.4.

## Connection fields

| Key | What it does |
|---|---|
| `host` | A node, or the balancer in front of the cluster. The dialog splits a pasted `https://` address into its parts. |
| `port` | The HTTP port, `4200` by default. The PostgreSQL port `5432` and `4300`, the one between nodes, are not used. |
| `user` | A user of the server. |
| `password` | The password of the user. |
| `database` | The schema a name without one is looked up in, called Schema in the dialog. Empty is the server's own, `doc`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

There are three ways to sign in:

- With a user and a password.
- With a user alone, for a server that knows the user by a client certificate or by the address.
- With nothing. A server without `auth.host_based`, or one that trusts the address, takes the connection for its superuser `crate`.

Test Connection says when a server let the connection in without a password, and as whom.
Through an SSH tunnel the server sees the address of the tunnel's far end, which is often one it trusts.

A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
An SSL mode that checks the certificate holds it against the host the connection is for, through an SSH tunnel as well.
An address has no path.
The name of the schema travels in a header, so it takes printable ASCII alone; write a schema of another name in front of the table.

## The account

`GRANT DQL TO studio` gives a user the reads of every table, or `GRANT DQL ON SCHEMA doc TO studio` those of one schema.
`COPY ... TO` needs `DQL` alone too.

Two system tables serve more than a panel:

```sql
GRANT DQL ON TABLE sys.jobs, sys.health TO studio
```

- `sys.jobs` is where a cancel finds its statement. Without it a cancelled statement may go on in the server, and the message says so.
- `sys.health` is where missing shards are read from. On 5.10.16 it lists a partitioned table for a user with `DQL` on the schema, and not for one with it on the table alone.

The overview and the sizes of tables need `sys.shards` and `sys.nodes` as well, and leave out what they may not read.
A user who is no superuser sees only its own statements in `sys.jobs`.

CrateDB answers for a table the user has no right to as for one that does not exist, and a message about such a name says so.

## Read-only connections

With Read-only on, the package sends a statement only where its first word is `SELECT`, `WITH`, `VALUES` or `SHOW`, or `EXPLAIN` with or without `ANALYZE` in front of one of the first three.
A request to CrateDB holds one statement, and its grammar has no write behind these words.
Blanks and comments before the word are not sent, so the server reads the word that was checked.
A statement that begins with another sign or with a letter outside of A to Z is sent on no connection.

What else keeps a write off:

| Boundary | What it does |
|---|---|
| a user with `DQL` alone | The server refuses every write to tables, users and settings, whoever asks. `COPY ... TO` is allowed and writes files. |
| `node.sql.read_only: true` in the configuration of a node | The node refuses every write with a message of its own. It takes no `KILL` either, so a cancel there cannot end a statement. |
| `BEGIN READ ONLY` | CrateDB accepts it, and it refuses nothing. |

Use a user with `DQL` alone where nothing may be changed.
Test Connection says when a read-only connection signs in as `crate`, which may do everything.

## Statements

The editor sends one statement at a time, behind a comment such as `/* libredb-0123456789abcdef */` that names the run.
A text may have 1 MiB; CrateDB itself may take less, and says so.

- Each statement is a request of its own. `SET`, `BEGIN`, `DECLARE` and the other statements that change a session hold for that request alone, and the result says so. `SET GLOBAL` holds for the cluster.
- CrateDB has no transactions: `BEGIN` and `COMMIT` are accepted and do nothing, and a change cannot be undone.
- A change shows in other statements after the next refresh of its table, every second unless the table sets it otherwise. `REFRESH TABLE` shows it at once, and a row that is read by its whole primary key is shown as it is.
- An `INSERT` from a query, a `COPY ... FROM` and an `UPDATE` by anything but the whole primary key leave out the rows that fail, such as a repeated key or a value a `CHECK` refuses, without an error. Compare the number of affected rows; `RETURN SUMMARY` behind a `COPY ... FROM` says what failed.
- A `DELETE` that drops whole partitions answers no number of rows, and the result says so.
- `COPY`, `KILL`, `DENY`, `RESTORE`, `OPTIMIZE`, `SET GLOBAL`, `RESET GLOBAL`, `SET LICENSE` and `CREATE OR REPLACE` ask for confirmation in Studio, beside the statements it always asks for.
- CrateDB has a plan for a query, an `INSERT` and a `COPY`. Another statement is refused before a plan of it is asked for.

An error shows its line and column as the editor counts them.

### Editing a cell

Studio's grid writes an `UPDATE` by the column `id`, or one whose name ends in `_id`, and checks first that the value names one row.
A `bigint` key keeps every digit there, and a member of an object is edited as the column `d['x']`.
A whole object, an array, a geographic value, a vector and a `bit` are not edited in the grid; write an `UPDATE`.
Studio reads the result again right after the change, so the package sends `REFRESH TABLE` for the table of such an `UPDATE` before it answers it, and the grid shows the new value.
It waits up to 2 seconds for that, and needs the right `DQL`, which a user who reads the table has.
Where the refresh does not come in that time, as with a shard away, the grid can show the old value although the new one is stored: run the query again a second later.
No other statement is followed by one.
A row another statement has just stored is found after the next refresh of its table.

### Pages

Studio writes `LIMIT` and `OFFSET` into a query that has none, so each page runs it again.
Without an `ORDER BY` the order is the server's and can change from page to page, and so can rows that are written in between.
The server builds the whole answer of a query before it sends the first row, so give an export of a large table a condition.

### Missing shards

CrateDB answers a read of a partitioned table with the rows it can reach, without an error.
So an `UPDATE`, a `DELETE` or a `CREATE TABLE ... AS` with a query of such a table in it goes by the rows that can be reached.
An `INSERT` and a `COPY` into a table with missing shards can store a part of what was sent, after about a minute.
So the package asks `sys.health` beside a query, an `INSERT`, an `UPDATE`, a `DELETE`, a `COPY` and a `CREATE`, at most once a second, and once in 10 seconds while it finds some, and the result names up to three tables with missing shards.
It names the tables of the server, whether the statement reads them or not.
An answer that takes more than 2 seconds longer than the statement is not waited for.

### Cancel and time

CrateDB goes on with a statement whose connection was closed, a read too.
So Cancel, and the end of the statement's time, look for the statement in `sys.jobs` by the comment in front of it and end it with `KILL`, on a read-only connection as well.
Nothing but that statement is ended.
A statement with the same comment that another user sends is left alone.
The message says that the server ended it once the server has said so, and rows a write had stored by then stay, whoever ended it.
Where that is not confirmed within 10 seconds, the message says that the statement may still run.
It also says so where the user may not read `sys.jobs`, where the server lists no statements because `stats.enabled` is off, and on a node that takes reads alone.

The time of a statement is what Studio waits for, less up to 3 seconds to end it, or the connection's statement timeout where that is shorter.
`ALTER USER studio SET (statement_timeout = '1m')` sets a limit in the server.
A write whose answer was lost says that it may have been carried out; no statement is sent a second time.

## What the values mean

- A `bigint` keeps every digit, also within an object and an array: one that a JavaScript number cannot hold is shown as its digits. A `numeric` is shown as the server writes it.
- `timestamp with time zone` is shown in UTC, as `2024-02-29T12:34:56.789Z`, and `timestamp without time zone` the same way without the `Z`. A `date` is its day, and a `time with time zone` has its offset.
- An object and an array are shown with their members. One with very many parts, or nested deeper than about 250 levels, is shown as the server's text.
- `NaN` and the infinities of a `real` and a `double precision` are shown as such.
- A `character(n)` has its blanks.
- Two columns of one name are told apart by a number behind the second.

## The tree

Each schema holds its tables, its views and its foreign tables, with their columns and the primary key.
The system schemas are listed too.
A closed table says `closed`.
Blob tables are in the schema `blob`.
A source is the statement that makes the object, and for a table also what its shards hold and its first 1,000 partitions.
CrateDB writes no such statement for a closed table and for its own tables, and the source shows its words.

The tree lists up to 5,000 schemas and 10,000 objects of a kind in a schema, and reads the columns of 200 objects at once.

## Monitoring

| Panel | What it shows |
|---|---|
| Overview | the version, the time since the start of the node that answers, tables, views, shards, missing and under-replicated shards, nodes, and the fullest heap and disk of a node |
| Sessions | the statements that run now |
| Tables | the 200 largest tables |

The rows of a table are those of its primary shards as of the last refresh, and its size is with the replicas.
Of a running statement the text is shown where it reads or changes rows; of any other, such as `CREATE USER` or `COPY`, the first word alone, because its text can hold a password.
A text is shown up to its first semicolon, since another statement can stand behind it.
The sessions are empty where `stats.enabled` is off.

## Masking

Studio masks a column by its whole name, so its built-in rules reach the column `email`.
They do not reach a member of an object: `SELECT d['email']` names its column `d['email']`, and so does the query the tree writes.
An administrator who wants those masked adds a rule with this pattern for each such word:

```text
(.*\[')?email('\])?
```

No rule by name reaches a member within the cell of its whole object, as in `SELECT d`, and none reaches a column that a query gives another name.
So masking hides what is on a screen and is no right.
What a user must not see belongs out of the reach of the user in CrateDB, in a table or behind a view it has the right to.

## Limits

- A row may have 16 MiB and a result 10,000 columns.
- An answer to the tree, a source or a panel may have 16 MiB and 2,000,000 values, and those to one call 32 MiB together.
- A request of the tree or a panel may take 30 seconds, and an open 10.
- 6 requests are open at once, and 2 more that end a statement.

## Security notes

- The password goes with each request, and is kept out of every message, also where a server repeats it.
- A redirect is refused, so a request goes to the configured host alone.
- Agent mode and MCP are closed for the package.

## Measured against live servers

`bun run live:cratedb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js: every type, 105 kinds of statements on a read-only connection, a million rows, each order in which a statement can be stopped, by what the server lists afterwards, and two nodes of which one is stopped.
Its `--capture` option writes the answers the tests replay.
