# SAP HANA

`@libredb/provider-saphana` connects LibreDB Studio to SAP HANA through the server's own SQL protocol.
It was measured on SAP HANA 2.0, express edition, release 2.00.089.06.
SAP HANA Cloud is not measured.
SAP HANA is a trademark of SAP SE; this package is not made or endorsed by SAP.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server's host. |
| `port` | The SQL port, default `30015`. For instance number NN it is `3NN15` for a first tenant, `3NN13` for the system database and `3NN41` and up for more tenants. SAP HANA, express edition, has `39017` for the system database and `39041` for its tenant `HXE`. |
| `user` | The user; its letter case does not matter for a name of letters, digits and `_`. |
| `password` | The user's password. |
| `database` | The tenant database; empty where `port` is the tenant's own. |
| `schema` | The schema of names a statement does not qualify, in its exact case; empty is the user's own. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

With `database` and the system database's port, the package asks the server for the tenant's port and connects to that port on the same host.
Through an SSH tunnel only one port is reached, so there the tenant's own port goes into `port` and `database` stays empty.

The sign-in is `SCRAMPBKDF2SHA256` or `SCRAMSHA256`, whichever the server takes.
Neither sends the password; with the first one the server has to prove that it knows the password too, and with the second one it gives no proof.
LDAP, Kerberos, SAML, JWT and X.509 sign-in are not supported, and neither is a connection string.
A user who has to change the password first is told so and cannot connect until that is done elsewhere.

A connection without TLS is made only to this machine, through an SSH tunnel, or with `allowInsecureAuth`: anybody on the path could read and change what it carries.
In every `verify-` SSL mode the certificate is checked against the host it is for, through an SSH tunnel too; the mode `require` checks nothing and shows a caution.
A connection that fails over TLS is not tried again without it.
A new tenant of the measured server made its certificate about a minute after its start, and no connection over TLS can be checked before that.

## What it supports

- The editor: any statement, one at a time, with `?` parameters, and every result of a procedure.
- Transactions, which `CREATE`, `ALTER` and `DROP` are a part of.
- Cancel, and the estimated plan of a query or of a statement that changes rows.
  The plan is read from the server's own table and rolled back, so nothing of it is kept and the statement never runs.
- The tree: schemas with their tables, views, procedures, functions, sequences, synonyms and triggers, the columns, keys and indexes of a table, and the server's own `CREATE` statement of each object.
- Health, and the panels Overview, Slow queries, Active sessions and Tables.
  A user without the privilege `CATALOG READ` is shown their own sessions and statements alone, and no count of connections.

A procedure, function, trigger or DO block that holds IF, WHILE or FOR cannot be run from the editor yet: the text is cut at its first END IF, END WHILE or END FOR, and SAP HANA refuses the first part.

Agent mode and MCP are closed, and there is no maintenance.

## Sessions

Each run of the editor has a connection of its own, and so has a transaction.
`SET`, `SET SCHEMA` and local temporary tables hold for that run and reach no other.
When such a connection was lost or was closed by a cancel, the next statement of the run is refused once, before anything is sent, and says so: on a new connection it would run without those settings, in another schema for example.
The one after it opens the new connection.
A statement is never sent a second time.

A cancel closes the connection of a statement the server is at, which makes the server end it and roll it back.
A statement that still waits behind another one of its run or its transaction, or whose rows are only held, is cancelled without its connection: the other one goes on.
On the measured server a statement that slept was gone within 10 ms, and one that kept two processors busy after one to two seconds.
After a stopped open, a cancel and a closed connection, the server listed no connection of the package.

A transaction the server ended, by itself or because a statement in it committed, takes no more statements: the next one is refused with the reason, since the server would run it in a new transaction.
That holds for a statement that already waited when the transaction ended.
A commit whose answer does not come says that it may or may not have taken effect.

## Read-only

On a read-only connection two things stand in front of a write.

The package reads each statement itself and sends only what it can tell is a query: one that starts with `SELECT` or `WITH`.
Refused before anything is sent:

- every other statement, `CALL`, `DO`, `SET` and `EXPLAIN` among them, and a second statement;
- `NEXTVAL`, `INTO`, `FOR UPDATE` and `FOR SHARE LOCK`;
- a comment that starts with `/*+`, since it can be a hint, which holds code: `WITH HINT (...)` at the end of the statement passes;
- a call of `EVALUATE_EXPRESSION` and `DETERMINE_DEFAULT_VALUE`, which evaluate a text;
- a quote or a comment that does not end, a letter outside ASCII outside quotes, and any sign no query has.

Then the server's own read-only setting is on for each connection, and it refuses every change of a table.
It does not cover sequences, the session and administration statements, which is why the package reads the statement first.
A function somebody made can draw from a sequence, and nothing in a query shows it.
The same holds for a view over such a function, for the result view of a procedure, and for a synonym of a function that evaluates a text.
Where that matters, connect with a user the server itself gives no right to write.

The connection of the tree and the panels has the server's read-only setting on every connection.

## What the values mean

- A whole number past 2^53 - 1 and every `DECIMAL` is text with all its digits.
  A `DECIMAL` or `SMALLDECIMAL` without a scale has an exponent where the server writes one: `1e35` and above, and with more than 34 digits behind the point, as `1e-35`.
- `BINARY`, `VARBINARY`, `BLOB` and the spatial types are `\x` and hexadecimal digits.
- `DATE`, `TIME`, `SECONDDATE` and `TIMESTAMP` are the server's text, with seven digits of a second for `TIMESTAMP`.
- The empty date, which SAP HANA keeps apart from `NULL`, is an empty text.
- A large object is shown whole or refused with its column and its size, never cut.
- A column of a type this package does not read is refused by its name: cast it to `NVARCHAR`.
- Two columns of one name are told apart by a number after the second.

A text ends at a NUL character for SAP HANA, so a statement that holds one is refused.

## Limits

| What | Limit | Constant |
|---|---|---|
| Bytes of one answer of the server | `33554432` | `MESSAGE_MAX_BYTES` |
| Bytes of all answers of one read of the tree or a panel | `67108864` | `MAX_CATALOG_BYTES` |
| Values of all of them, each row counted as one more | `3000000` | `MAX_CATALOG_VALUES` |
| Bytes of one statement | `4194304` | `STATEMENT_MAX_BYTES` |
| Bytes of all parameters of a statement | `16777216` | `PARAMETERS_MAX_BYTES` |
| Bytes of one large object | `16777216` | `LOB_MAX_BYTES` |
| Columns of a result | `4096` | `MAX_COLUMNS` |
| Columns of all results of a statement | `16384` | `MAX_ANSWER_COLUMNS` |
| Rows of one fetch | `32767` | `MAX_FETCH_ROWS` |
| Schemas of the tree | `10000` | `MAX_SCHEMAS` |
| Names in one list of the tree | `50000` | `MAX_LISTED` |
| Tables described at once | `2000` | `MAX_DESCRIBED` |
| Columns of all of them | `200000` | `MAX_DESCRIBED_COLUMNS` |
| Connections that run statements at once | `4` | `MAX_STATEMENT_SESSIONS` |
| Milliseconds a statement waits for one | `10000` | `SESSION_WAIT_MS` |
| Milliseconds for each step of an open | `8000` | `LOGIN_TIMEOUT_MS` |
| Characters of the server's words in an error | `4000` | `SERVER_TEXT_MAX_CHARACTERS` |
| Bytes of a server's text that is quoted at all | `65536` | `SERVER_TEXT_READ_BYTES` |

The server answers 32 rows with a statement, and each next fetch asks for as many as fit in about 1 MiB by the size of the last.

## Measured against a live server

`tests/live/saphana-live.ts` starts SAP HANA, express edition, in a container of its own, fills it, and checks the built bundle under Bun and under Node.js.
That edition has a licence of SAP's: the script starts nothing until the developer who runs it sets `SAP_HANA_EXPRESS_LICENSE=accept`, and no workflow of this repository runs it.
It needs 14 GB of free memory and takes about six minutes.
Its `--capture` option writes the answers the tests replay.

Not measured: SAP HANA Cloud, SAP HANA 1.0, a system of several hosts, a server that offers `SCRAMSHA256` alone, and spatial types beyond a point.
