# SQL Server

`@libredb/provider-mssql` connects LibreDB Studio to Microsoft SQL Server over TDS, through the `mssql` driver on `tedious`.
The manifest's `compatibility` names SQL Server 2022 at 16.0.4265.3.

## Connection fields

The manifest's fields are `host`, `port`, `user`, `password`, `database` and Instance Name (`instanceName`), with port 1433 by default.
SQL Server takes no connection string, so `host` is always required (`src/connection.ts`).

- `database`: optional; where it is left out or empty, the server opens the login's default database, usually `master`, and short names, monitoring and the agent read that database.
  The object tree lists every database the login can open either way, but for Azure SQL Database, where it shows only the one opened.
  A login whose default database cannot be opened reads the server's own reason, error 4064, `Cannot open user default database. Login failed.`
  A contained user signs in only with its own database named.
  Its list also shows `master` and `tempdb`, which that user cannot open.
  Studio can fill `database` from the server's own list of databases, the ones the object tree shows.
- Instance Name (`instanceName`): a named instance, such as `SQLEXPRESS`, left empty for the default instance; when it is set, the package asks the server's SQL Server Browser on UDP port 1434 for that instance's TCP port and dials that port, through the same egress service as every other socket (`src/instance-port.ts`).
- A field of the wrong type is refused by name.

Each request runs under a 60 second timeout where the open names none.
A pasted `mssql://` or `sqlserver://` URL, or an ADO.NET `Server=...` string, fills the form through the package's paste reader (`src/paste.ts`).

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`:

| Mode | Encrypted | Certificate verified |
|---|---|---|
| `disable` | No | No |
| `require` | Yes | No |
| `verify-system`, `verify-ca`, `verify-full` | Yes | Yes |

Where the connection states no TLS mode, the session is encrypted, and the certificate is verified only for an Azure SQL Database host (`.database.windows.net`).
A server that offers no encryption is refused, unless the mode is `disable`.
An SSH tunnel is offered.

## What it supports

- The console runs statements with bound parameters, an offset and in read-only mode, and offers cancel and transactions (`calls.console`).
- A result is read from the server as Studio asks for its rows (`src/reading.ts`), so a large one takes no more memory than the page that shows it.
  One that ends within 256 KiB and 10,000 rows is answered whole; of a larger one the server keeps the rows nobody has asked for yet.
  The batch is read to its end even where its page is full early, and those rows are dropped, since a later statement of it may still write: the page of such a one is answered once the batch has ended, and Cancel ends it sooner outside a transaction.
  The later results of a batch are kept only while they are as small together, and past that they are counted.
  A batch that fails keeps none of its rows, and its failure is the last error the server sent.
- A commit or a rollback waits until the results of its transaction are read or closed.
  Closing the session cancels them and rolls the transaction back, and refuses a commit that still waits.
- A connection on which one batch or one transaction read more than 4 MiB is closed after it, or after a later batch where one of a caller's own left a transaction open on it: the kernel keeps a receive buffer of up to 32 MiB for such a connection, which counts as Studio's memory.
  What a `SET` or a temporary table left in that session ends with it, as it does where the pool closes an idle connection.
- An editor's session has a `TEXTSIZE` of 64 MiB, which bounds what the server sends of one `varchar(max)`, `nvarchar(max)`, `varbinary(max)`, `text`, `ntext` or `image` value; a `SET TEXTSIZE` of a batch's own takes its place until that batch ends.
  The server does not apply it to an `xml` value, a `FOR JSON` or `FOR XML` result or a spatial value, so each of those is held whole however large it is.
- The object tree has two container levels, the database and the schema, and seven kinds: table, view, stored procedure, function, trigger, synonym and sequence; views, procedures, functions and triggers show their source.
- Maintenance: Analyze (`UPDATE STATISTICS` on a table, `sp_updatestats` on the database), Check (`DBCC CHECKDB`), Optimize (`ALTER INDEX ALL ... REBUILD`) and kill of a session (`KILL <spid>`).
  All but kill need a connection that names a database.
- The seven monitoring panels and pool statistics.
- Cancel ends the running request through the driver.

## What it refuses

- An open handed no egress service, before anything is dialled.
- A row with a value of 32 MiB or more, which no page can show; the refusal says how to read a part of it.
- Analyze, Check and Optimize, on one table as well, on a connection that names no database, before anything is sent: they would run in the login's default database, which nobody named.
- A read-only statement on a session not opened under the agent read-only profile.
- Under the agent profile: a principal that holds any of the server roles `sysadmin`, `securityadmin`, `serveradmin`, `setupadmin`, `processadmin`, `diskadmin`, `dbcreator` or `bulkadmin`, the database roles `db_owner`, `db_accessadmin`, `db_securityadmin`, `db_ddladmin`, `db_backupoperator` or `db_datawriter`, `CONTROL SERVER` or `ADMINISTER BULK OPERATIONS`; and a principal without `SHOWPLAN` on the database.
  The database roles and `SHOWPLAN` are read in the database the session is in, which is the login's default database where the connection names none; the refusal over `SHOWPLAN` then says so.
- Under the agent profile, before anything is sent: a statement that reads a source outside the server's databases or advances a sequence; "Agent statements" below states the rule.
- Under the agent profile: a batch that compiles to more than one statement or to any statement class but `SELECT`, a `FOR JSON` or `FOR XML` result, a value the server cut at the byte budget, and a statement that runs past its time budget (`src/refusals.ts`).

## Measured against a live server

Two of the three live checks run against a server the caller names (`MSSQL_TEST_PORT`, `MSSQL_TEST_PASSWORD`) and pin no image or version; the third starts its own container.

`tests/live/mssql-agent-boundary.ts` sends each read the rule of "Agent statements" refuses without the package first, where it changes a row, a sequence or answers what no database holds, and asserts that the package then refuses it with nothing changed, and that ordinary reads answer, one of a linked server's table among them.

`tests/live/mssql-zoneless-values.ts` asserts that `time`, `date`, `datetime2`, `datetime` and `smalldatetime` read through the package as the engine's own `CONVERT` text, that the raw driver value is still a `Date`, and that `datetimeoffset` still arrives as a `Date`.

`tests/live/mssql-large-result-live.ts` starts its own container, `mcr.microsoft.com/mssql/server:2022-latest`, and reads results of a million rows over an encrypted connection, under Node with an old space of 96 MiB.
It asserts that a page states the batch's count, that the rows nobody asked for wait at the server, that a batch that writes after its first result has written once ten of its rows were read, that a cancel ends a batch whose rows wait or are read to nobody, that a failure after half a million rows is the batch's own, that a transaction's session state comes with the close, that a commit and a rollback wait for a result and the end of the session cancels one, that a batch that ends its transaction itself keeps its connection until it ended, that a connection which read a large result is closed after it or after the transaction open on it, that a value of 100 MiB is refused by name, that a session killed while rows wait, sixty times over, ends in a failure the caller gets or in every row, that later results are counted, and that the session answers its next statement after each.

## Security notes

**Agent statements.** SQL Server has no read-only transaction, so the boundary has five layers.
The principal is checked at open for the roles and permissions listed above and must hold `SHOWPLAN`.
What a statement calls is checked before it is sent (`src/agent-read.ts`), since no other layer sees a read that reaches past the server's databases.
It is refused when it:

- uses `OPENQUERY`, `OPENROWSET` or `OPENDATASOURCE`, which read another source by a text or a path of the statement's own;
- uses `NEXT VALUE FOR`, whose step a rollback does not set back;
- calls a function of the schema `sys` that is not on the package's list of those that only read what the databases hold, as `sys.dm_os_enumerate_filesystem` is not, which lists the files of the server's machine; the server resolves each called name itself, by `OBJECT_ID`;
- has a comment that begins right after another character than white space, a number that runs into a word, or a `$` that stands right before neither digits nor a name, since the server reads such a text in ways of its own (`$ --1` holds no comment);
- has a character outside its texts and quoted names that is no letter, no digit and no mark of the language, as a backslash and a no-break space are none;
- calls more than 2,000 names.

It is then compiled under `SET SHOWPLAN_ALL ON`, and is admitted only when it compiles to exactly one statement, counted by distinct `StmtId`, whose classes are `SELECT` or `SELECT WITHOUT QUERY`.
`SET ROWCOUNT` is set one row past the row budget, so the server stops an unbounded result.
The transaction is always rolled back.
`SET ROWCOUNT`, `SET SHOWPLAN_ALL` and `SET LOCK_TIMEOUT` survive a rollback, so each is reset on the same connection afterwards, and a reset that fails ends the pool.
What an admitted SELECT may read is bounded only by the principal's grants, the tables of a linked server it holds a login for among them.
What a view or a function of the database does in its own body is not followed.

**TLS through a tunnel.** Through an SSH tunnel the certificate is checked against the host the tunnel forwards to, which is also the server name sent (`tests/integration/tls-identity.test.ts`).
