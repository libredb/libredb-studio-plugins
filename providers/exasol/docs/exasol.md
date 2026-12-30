# Exasol

`@libredb/provider-exasol` runs SQL on Exasol and shows its schemas, over the WebSocket protocol Exasol publishes for its clients.
The package has been run against the free single-node edition of Exasol 2026.2.0.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One node of the database. A list or a range of nodes is not taken, and neither is a fingerprint behind the name. |
| `port` | Default `8563`. |
| `database` | The schema a name without one is looked for in; the dialog calls it Schema. The tree shows every schema either way. |
| `user`, `password` | A user of Exasol; both are required. |
| `tlsServerName` | The name the certificate is for, where that is not the host: a server that made its own certificate names `localhost`. |

A user signs in with a password.
OpenID and access tokens are not offered.

### The certificate

The connection always uses TLS and always checks the certificate, so the dialog offers `verify-system`, `verify-ca` and `verify-full` alone.
A server that was not given a certificate makes one for itself, which no public authority knows.
To use it, read it from the server and check it once:

1. Save it: `openssl s_client -connect <host>:8563 </dev/null | openssl x509 > exasol.pem`.
2. Print its fingerprint: `openssl x509 -in exasol.pem -noout -fingerprint -sha256`.
3. Compare that with the fingerprint an administrator reads on the server itself, or that Exasol's own tools show behind the host's name.
4. Paste the file's text under CA Certificate, choose `verify-full`, and fill in `tlsServerName` where the certificate names another host.

A certificate of a public authority needs `verify-system` and nothing else.
Through an SSH tunnel the certificate is checked for the host behind the tunnel.

## A user for reading

```sql
CREATE USER studio_reader IDENTIFIED BY "<password>";
GRANT CREATE SESSION TO studio_reader;
GRANT SELECT ON SCHEMA sales TO studio_reader;
```

The server holds such a user to reading, whatever Studio sends.
Test Connection says so where a read-only connection is opened by a user with more rights than these.

## What it supports

- The tree: the schemas, each with its tables, views, functions and scripts, as far as the user may see them.
  A table has its rows and bytes, its columns with their defaults, its primary key and its foreign keys.
  Exasol makes its indexes by itself and gives them no names, so the list of indexes is empty.
- A source: the text of a view, a function or a script as the server keeps it, as a statement that makes it again, with the schema and the name it has now.
  The server keeps a view and a function as they were written, but for the schema and the name, which are the present ones here.
  It writes the head of a script anew.
- Statements with their rows, pages and Cancel.
- Health, an overview, the sessions, the largest tables, and the bytes of each schema.
  The panel of the sessions shows the kind of the statement each one runs; its text stands in a view of the server that only an administrator may read.

There is no plan, since Exasol shows one only of a statement that was run.
Agent mode and MCP are closed.

## Statements

One statement is run at a time, and each run has a session of its own.
Each statement is committed as it ends, so no transaction spans two runs, and `COMMIT` and `ROLLBACK` are refused.
`OPEN SCHEMA`, `CLOSE SCHEMA`, `ALTER SESSION` and `IMPERSONATE` would not hold for the next run and are refused too: write `SCHEMA.TABLE`, or fill in Schema.
No statement is sent a second time.
One that ends without an answer says what may have become of it.

The body of a script may hold a `;`, and the server takes a script up to its end.
Where the editor splits a text into statements, select the whole script and run the selection.

### Pages

The text is sent as it was typed.
A later page runs the statement again and passes over the rows before it.
Without `ORDER BY` the server may answer the rows in another order each time, so write `ORDER BY` where the order matters.

### Cancel

- A statement that was stopped is ended on the server, and nothing of it stays.
- A script that was stopped keeps what it had committed by then.
  One whose rows are coming was carried out, and only the reading ends.
- A `RECOMPRESS` or `REORGANIZE` of several tables commits behind each, so those it was through with stay as it left them.
  It changes no value.
- An `IMPORT` that was stopped leaves nothing in the database.
- An `EXPORT` that was stopped may leave a part of its file.
- A read whose rows are coming is ended by closing its session.
- A statement that finished before the stop arrived is answered as finished.

### A write that waits

Exasol lets one transaction at a time write to a table, so a write waits while another session has changed the same table and not ended its transaction.
The panel of the sessions names the one it waits for.
Cancel ends the waiting write.
An administrator ends the other one with `KILL STATEMENT IN SESSION <id>` or `KILL SESSION <id>`.

## Read-only connections

Three things hold a read-only connection.

First, the package reads the text itself and sends only what it knows as a read; everything else is refused before a connection to the server is opened.

- The statement starts with `SELECT`, `WITH`, `VALUES`, `TABLE`, `DESC`, `DESCRIBE` or `EXPLAIN VIRTUAL`.
- It holds no `INTO`, `IMPORT`, `EXPORT` or other word of a write outside of quotes and comments: `SELECT ... INTO TABLE` makes a table.
- Every name with a parenthesis behind it is a word of the grammar or one of the server's own functions.
  A function or script a user made is refused, and so is any name in quotes that is called.
  `JSON_EXTRACT` is refused as well, and `NOW` with something between its parentheses.
- A character outside the grammar, or a quote or comment without an end, is refused.

Second, its session never commits, so the server undoes what a statement changed.
That does not hold a `RECOMPRESS`, a `REORGANIZE` or a script with a `COMMIT` in it, which commit by themselves; the first rule refuses all three.

Third, its session runs without a pre-processor script, which could rewrite a statement on the server.
On a connection that writes, the script the administrator set runs as it always does.

A view is a read, whatever stands in it.
It may call a function or a script its owner wrote, read from another system with `IMPORT`, or stand in a virtual schema whose adapter script asks another system.
What such a script does outside of the database is not undone.
Only the rights of the user hold that, which is why a user for reading is the safest choice.

## What the values mean

- An empty text is NULL in Exasol, so both are shown as null.
- A whole number past what a JavaScript number holds and a `DECIMAL` with digits behind the point are shown as text with every digit.
- A `DECIMAL` is shown without the zeros at its end, as the server sends it.
- Dates, times and numbers in text have the formats of the session, `NLS_TIMESTAMP_FORMAT` and the others an administrator can set for the system.
  A column that keeps more digits of a second than the format shows is named in a notice; `TO_CHAR(<column>, 'YYYY-MM-DD HH24:MI:SS.FF9')` shows them all.
- `TIMESTAMP WITH LOCAL TIME ZONE` is shown in the time zone of the session, the `TIME_ZONE` an administrator can set for the system.
- `GEOMETRY`, `HASHTYPE` and the intervals are text.
- A column of a type the package does not know is shown as the server sent it, and the result says so.
- A column name that comes twice gets a number behind it.

## Limits

| What | Value | Constant |
|---|---|---|
| Bytes of a statement | `4194304` | `MAX_STATEMENT_BYTES` |
| Columns of a result | `10000` | `MAX_COLUMNS` |
| MiB of one message of the server | `80` | `MAX_MESSAGE_MIB` |
| MiB of one answer to the tree, a source or a panel | `16` | `MAX_RESULT_MIB` |
| MiB of all answers to one such call | `32` | `MAX_CALL_MIB` |
| Schemas, and objects of one kind in a schema | `10000` | `MAX_LISTED` |
| Tables whose columns are read together | `200` | `MAX_DESCRIBED` |
| Sessions in the panel | `200` | `MAX_SESSIONS` |
| Tables, and schemas, in the panels | `1000` | `MAX_FIGURES` |
| KiB of a server's text that are looked through before it is quoted | `64` | `MAX_READ_KIB` |
| Milliseconds for each step of opening a connection | `8000` | `STEP_TIMEOUT_MS` |
| Milliseconds for a call that is not a statement | `30000` | `CALL_TIMEOUT_MS` |
| Milliseconds for a stop | `10000` | `STOP_TIMEOUT_MS` |

A schema with more objects of a kind than the limit is refused and not listed in part.
A result whose message is larger is refused: name fewer columns, or cut long texts with `SUBSTR`.

## The live check

`bun run live:exasol --accept-exasol-terms` starts the server in a container of its own and checks the built bundle under Bun and under Node.js.
The server has terms of Exasol's, which the person who starts the check accepts; without the flag the script says where they stand and ends.
The check covers the sign-in, the types, pages, stops, read-only connections, and the tree and panels of a user who may only read.
It does not cover a cluster of several nodes, Exasol SaaS, other releases, virtual schemas, or scripts in Python and Java.

## Security notes

- The password is sent once for each session, encrypted with a key the server gives, inside of TLS and after the certificate was checked.
- A text of the server that holds the password is not shown: as it is, in base64, percent-encoded, with the escapes of JSON, or encrypted as it was sent.
  Another form, such as hexadecimal digits or other capitals, is not looked for.
- What stands between single quotes in an error of the server is not shown, since it may be a value of a row.
  The name of an object, which the server puts in double quotes, is shown.
- A view may hold the password of an `IMPORT`.
  The package shows `'***'` in its place, but whoever may see the view can read it with a statement: use a `CONNECTION` object in its place.
- The body of a script is shown as it is, a password in it too.
- Test Connection warns where the user `SYS` still has the password Exasol is delivered with.
