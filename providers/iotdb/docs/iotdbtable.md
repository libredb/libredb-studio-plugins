# Apache IoTDB (table model)

This connection type shows the table model of Apache IoTDB, which servers of the 2.x line have; the package has been run against 2.0.12.
It speaks the native protocol of the server, as the type for the tree model does.

[iotdb.md](iotdb.md) holds for this type too: how to tell the two types apart, TLS, times and zones, statements, pages, Cancel, the values, the limits and what was measured.
This page says what is different.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The address of a DataNode. |
| `port` | Default `6667`. |
| `database` | The database a table name without one is looked for in. |
| `user`, `password` | A user of IoTDB; both are required. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A Database the server does not have is refused as the connection is opened.
The tree shows every database either way.

## Tree

The databases come first, the server's own `information_schema` among them, and in each its tables and views.
A column has its category behind its type, such as `STRING TAG`, and the time and the tags of a row together are its key.
The source of a table is its definition as the server writes it, without the name of its database, and its first 1,000 devices.
The server keeps no definition of the views in `information_schema`.
Names are kept in small letters, and a name in capitals finds the same table.

## The editor

- Each run has a session of its own, so `USE`, `PREPARE`, `EXECUTE` and `DEALLOCATE` would not hold for the next one and are refused: write `database.table`, or fill in Database.
- Comments are `-- ` and `/* */`, and they are sent as they are.
- A later page runs the statement again, so write `ORDER BY` where the order matters.
- A table that does not exist is an error and no empty result.
- An export as `INSERT` statements names the columns as the table does.

## Read-only connections

A statement begins with `SELECT`, `WITH`, `FROM`, `TABLE`, `SHOW`, `COUNT`, `LIST`, `DESC` or `DESCRIBE`, or with `EXPLAIN` of one of the first four.
A name with a letter outside ASCII has to stand in double quotes.
A read-only connection does not send `FORECAST`, `CLASSIFY`, `READ_TSFILE`, `MATCH_RECOGNIZE` or a function a user installed.
Run `MATCH_RECOGNIZE` on a connection that is not marked read-only.
Turn off Read-only in the connection's settings to run a text it does not send.

`COLUMNS` and `TRY_CAST` are sent from IoTDB 2.0.12 on, and `EXPLAIN` with a `FORMAT`.
Some words of the grammar can be the name of a function a user installed, so write these forms in another way:

| Not sent | Write |
|---|---|
| `SELECT ALL (a)` | `SELECT ALL a` |
| `ROW(a, b)` | `(a, b)` |
| `EXPLAIN EXECUTE ...` | `EXPLAIN` with the `SELECT` itself |

A user who may only read one database:

```sql
CREATE USER reader 'Change-Me-1'
GRANT SELECT ON DATABASE plant TO USER reader
```
