# Oracle

`@libredb/provider-oracle` connects LibreDB Studio to Oracle Database through `node-oracledb` 26.2.0, in Thin mode by default.
The manifest's `compatibility` names Oracle AI Database 26ai Free at 23.26.3.0.0, measured through node-oracledb 26.0.0, and at 23.26.4.0.0, measured through 26.1.0, both in Thin mode.

## Connection fields

The manifest's fields are `host`, `port`, `user`, `password`, `database`, `connectionString` and Service Name (`serviceName`), with port 1521 by default (`src/connection.ts`).

- `connectionString`: handed to the driver as its connect string, as written; Host is not required beside it.
  The connection dialog draws no field for it, and a seeded connection can state it.
- `host`: required when there is no connection string.
- Service Name (`serviceName`): the service the listener routes to.
- `database`: the service too, where Service Name is empty.
  A field of only white space counts as empty.
  Where both are empty and there is no connection string, the connection names no database: it opens `ORCL`, and the listener's default service only where the listener does not know `ORCL`, and it reaches the whole server (below).
- A field of the wrong type is refused by name.

The package dials `host:port/service`, or `host:port` for the listener's default service, prefixed `tcps://` in every TLS mode but `disable`.

A pasted `oracle://` URL fills the host, port, user and database from the manifest's declared URL form.

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`verify-system` and `verify-full` also match the server certificate's name (`sslServerDNMatch`); `require` and `verify-ca` do not.
A CA certificate the connection carries checks the server in place of the runtime's own authorities, and a client certificate is shown with its key.
Each of the three fields is read for what it is for alone, so a private key pasted with the CA, or a chain pasted with the client's key, changes nothing.
Oracle's own TCPS listener asks for a second TLS handshake on the same socket: under Node.js, which Studio's image runs, it is given, and under Bun 1.5.0 the open fails there with "Invalid socket".
In Thick mode the Oracle client library reads its own wallet, and none of these certificates reaches it.
An SSH tunnel is offered.

Thick mode is the operator's opt-in: the environment variable `ORACLE_CLIENT_LIB_DIR`, which the manifest declares under `runtime.env`, names an Oracle Instant Client directory, and the first session opened with it set loads Thick mode for the whole process (`src/thick-mode.ts`).
The manifest ships the Thick mode addon for macOS arm64, Linux arm64 and x64 on glibc, and Windows x64; on musl there is none, so such a build stays in Thin mode and refuses `ORACLE_CLIENT_LIB_DIR` with the driver's NJS-045, named.
`runtime.native` states `neededWith: ORACLE_CLIENT_LIB_DIR`: without the variable every connection runs in Thin mode and the addon is never loaded, so a Studio can install this package from npm, where it holds no addon.
Where the variable is set, Studio uses the package it came with.

## What it supports

- The console runs statements with bound parameters, an offset and in read-only mode, and offers cancel and transactions (`calls.console`).
- A result is read from the server as Studio asks for its rows (`src/rows.ts`), so a large one takes no more memory than the page that shows it.
  One that ends within 256 KiB and 10,000 rows is answered whole, with its row count; a larger one keeps its cursor and its connection until it is read to its end or closed.
  The rows are fetched in parts: up to 1,000 rows and 8 MiB where the columns say how large a value can be, and up to 16 rows where one does not, as a CLOB, a BLOB, a LONG or JSON.
  A cursor in a column is read whole with its row.
- A commit or a rollback waits until the results of its transaction are read or closed, and the statements of a transaction take turns on its connection, the close of a result among them.
  Closing the session ends them and rolls the transaction back.
- A result a PL/SQL block returns beside its answer (`DBMS_SQL.RETURN_RESULT`) is closed unread.
- The object tree covers one container level, the schema, and nine kinds, each with its source: table, view, materialized view, synonym, sequence, package, procedure, function and trigger.
- A connection that names no database lists the containers of its server above the schemas, and the dialog fills Database Name from the same list.
  The root comes first, then every open pluggable database by name; the seed, and a pluggable database that is only mounted, are left out.
  Each is named by the service that opens it: the pluggable database's name, followed by the root's `DB_DOMAIN` where one is set.
  On a database that is no container database, or where the service that answered is a pluggable database's, the list is that one database.
  The list is read from `V$PDBS` in the root, which SYSTEM may read and another common user needs two grants there for.
  SYS runs them: SYSTEM's `GRANT` fails with ORA-01031.

  ```sql
  GRANT SELECT ON SYS.V_$PDBS TO C##READER;
  ALTER USER C##READER SET CONTAINER_DATA = ALL FOR SYS.V_$PDBS CONTAINER = CURRENT;
  ```

- Maintenance: Analyze (`DBMS_STATS` on a table or the schema), Optimize (an index rebuild) and kill of a session (`ALTER SYSTEM KILL SESSION`, by `SID,SERIAL#`).
- The seven monitoring panels and pool statistics.
- Cancel breaks the running call on its connection (`break()`), as leaving the page does for a statement that begins with SELECT or WITH.
  The connection then makes one more round trip before it is used again, because a break that reaches the server late is answered to whatever comes next.
  A result that only waits for its reader is ended without a break.

## What it refuses

- `verify-system` and `verify-full` through an SSH tunnel, before any socket opens: through a tunnel node-oracledb 26.2.0 can check only the local address it dials, so use `verify-ca` through a tunnel, or connect without it.
- A connection string beside an SSH tunnel: the driver would dial the address the string names, past the tunnel.
- A `?`, a `(` or a `)` in Service Name, or in Database Name where it stands in for it, because each belongs to a connect string and not to a service name.
- On a connection that names no database, a statement, a transaction and maintenance other than a kill, until a container is chosen: in the root, and in whatever the listener's default service opened.
  On `ORCL` they run as they always did, unless `ORCL` is a root; to work in such a root, choose it or write `ORCL` in Database Name.
- The list of containers to a user who may not read `V$PDBS`, naming the two grants.
  Without the second one the server answers no row and no error, which is refused the same way, never shown as an empty list.
- A connection that names no database where the listener knows no `ORCL` and has no default service.
- A connect string that names a wallet directory (`wallet_location`, `MY_WALLET_DIRECTORY` or `WALLET_LOCATION`), in any spelling the driver reads; the certificates are set in the SSL / TLS settings, and `SYSTEM` is accepted.
- Beside a TLS mode that encrypts, a client certificate without its key, a key without its certificate or of another one, a key that needs a passphrase, and a certificate field that holds no certificate.
- Beside a TLS mode that encrypts, a connect string that does not ask for TCPS at every address, or a TNS alias.
- Beside `verify-system` or `verify-full`, a connect string that turns the server name check off (`SSL_SERVER_DN_MATCH` off or `SSL_ALLOW_WEAK_DN_MATCH` on).
- A read-only statement on a session not opened under the agent read-only profile, and an estimating plan for the agent.
- A row of more than 32 MiB, as the bytes the server sends, the rows of its cursors included; the refusal says how to read a part of it.
  The result ends there, and each later read of it answers the same refusal.
  A national text (NCLOB) is sent as two bytes a letter, so one of more than 16,777,216 letters is refused.
- Under the agent profile: a user that fails any check of `src/agent-read.ts` (below), and a result column of type BFILE, object or cursor.

## Limits

- A pluggable database whose name is one letter, on a server with no `DB_DOMAIN`, is listed and does not open: the driver reads no such service name (NJS-515).
- Where the listener's default service opens a pluggable database that sets a `DB_DOMAIN` of its own, the one name listed does not open: the session reports its own domain, and the listener registers the root's.
  Write the service name in Database Name there.
- Where the listener knows its default service only from a static `SID_LIST` entry, or that service is a proxy pluggable database's, the database it opened is listed as `SYS$USERS`, which does not open (NJS-515).
- The application root clone Oracle creates when an application is upgraded in an application container is listed and does not open (NJS-518): the listener has no service for it.
- A restricted pluggable database, or one the user has no CREATE SESSION in, is listed, and opening it answers in the server's words.
- On RAC the list should be what is open on the instance that answered, since `V$PDBS` reads one instance; this was not measured.
- An agent reads one chosen database, signed in as a READ ONLY user of that database: Oracle refuses to set a common user READ ONLY (ORA-28192).

- In Thick mode the Oracle client library reads a value whole before the package sees it, so a single value past 32 MiB is held once before its row is refused.
- One part can hold several large values: where small rows are followed by large ones, up to 16 rows come together.
  The parts begin at 2 rows and double, so a page of 500 rows with such a column takes about 35 round trips to the server.
- Leaving the page of a statement that begins with SELECT or WITH stops it, also where a function it calls writes: what that function committed in a transaction of its own stays.
  One that declares a function or a procedure of its own after WITH runs to its end.

## Measured against a live server

`tests/live/oracle-large-result.ts` (`live:large-result`) starts its own server and reads large results to their end, a page of them and values at and past 32 MiB, cancels statements at 40 moments and runs the next one on the same connection, and checks how much memory each case took.
It was run on Oracle AI Database 26ai Free 23.26.4.0.0 through node-oracledb 26.2.0 in Thin mode, under Bun and under Node.js 24.24.0; Thick mode was not.

`tests/live/oracle-server-level.ts` (`live:server-level`) creates pluggable databases and common users on a server the caller names, and checks the list, each listed name, each refusal above and an `ORCL` outside the root, with and without a `DB_DOMAIN`.
It was run on Oracle AI Database 26ai Free 23.26.4.0.0 in Thin mode; Thick mode, a server before 21c and RAC were not.

TLS was checked by hand against the TCPS listener of that server, under Node.js 24.24.0, in TLS 1.2 and 1.3.
`require`, `verify-ca` and `verify-full` open with the server's CA, `verify-system` where that CA is one of the runtime's own authorities, and a listener that asks for a client certificate is given it.
Another CA, another name under `verify-full` and a client without the certificate are refused.

`tests/live/oracle-zoneless-values.ts` runs against a server the caller names (`ORACLE_TEST_PORT`, `ORACLE_TEST_PASSWORD`); its run line starts `gvenzl/oracle-free:slim`, with no version tag.
Under the process zones UTC, Europe/Istanbul and America/Los_Angeles it asserts that `DATE` and `TIMESTAMP` read through the package as the server's own `TO_CHAR` text, that the raw driver value is still the shifted `Date`, and that `TIMESTAMP WITH TIME ZONE` still arrives as a `Date`.

The agent boundary was designed from recorded `sqlplus` transcripts under `tests/fixtures/oracle/23.26.3-free/agent-boundary/`, taken on `gvenzl/oracle-free:slim` pinned by digest; `run.sh` there re-records them.
They are recordings, not a test that runs.

## Security notes

**Agent statements.** The boundary is the agent user's: a user set `ALTER USER ... READ ONLY`, which Oracle Database 23ai and later refuse every write for.
READ ONLY does not stop what the user reaches through others, such as a sequence's `NEXTVAL` or a definer's-rights unit, so before every statement, on that statement's own session, the package proves from the dictionary that the user reaches none of it (`src/agent-read.ts`): `USER_USERS.READ_ONLY` reads YES (a server without that column is refused); every granted role is a default role; no EXECUTE on code that is not Oracle's own; no view that calls code, and no invalid such view; no virtual column; no row-level security policy with a function that is not Oracle's, and no fine-grained auditing policy with a condition or a handler that is not Oracle's, anywhere in the database; no privilege on a sequence that is not Oracle's, and no sequence owned; no EXECUTE on packages that reach the network or server files, and no privilege on a directory; no system privilege but CREATE SESSION; no database link; and no privilege on an object of an Oracle-maintained schema but the two policy catalogs.
Every finding is named in one refusal.
Each statement runs on a session opened for it alone, never pooled, inside `SET TRANSACTION READ ONLY` with `autoCommit` off, under the driver's `callTimeout`, and ends with the driver's `rollback()` and sign-off.
The row budget is fetched one row past its limit, and every value, a whole CLOB or BLOB included, counts against the byte budget; the read stops at the part that passes it.
Oracle's own sequences granted to PUBLIC are not refused, so four of them can still be advanced, which changes no data.
