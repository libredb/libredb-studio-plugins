# Db2 LUW

The `db2` engine connects LibreDB Studio to IBM Db2 for Linux, UNIX and Windows.
`@libredb/provider-db2` serves it through the db2-node driver, whose native addon the package ships for each target its manifest lists under `runtime.native`.

## Connection

The fields are `host`, `port`, `user`, `password`, `database`, `connectionString` and `allowInsecureAuth`; the port defaults to 50000.
Host, database and user are required (`src/connection.ts`).
A `connectionString` must start with `db2://` and may carry only the TLS parameters `ssl` (`true`, `1`, `false`, `0`) or `security=SSL`, never both; any other parameter, or a TLS value that names no mode, is refused by name.
`ssl=true` and `security=SSL` read as the mode `verify-system`.
The URL's fields win over the form's, except the dial address while an SSH tunnel is open, which is always the tunnel's local end.
A TLS mode under SSL / TLS and a different one in the URL are refused until they agree.
A pasted `db2://` text fills the form through the package's paste reader (`src/paste.ts`); a TLS value it cannot map is named in a caution and the mode is left as it was.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
A connection with no TLS, or `disable`, is refused unless `allowInsecureAuth` is ticked, because the driver then sends the password in cleartext; the opt-in is passed to db2-node as its plaintext mechanism by name.
`verify-ca` checks the chain but not the server's name, so it is refused without the server's CA certificate.
A client certificate and key are refused: db2-node 1.0.27 has no client-certificate authentication.
Through an SSH tunnel, `verify-system` and `verify-full` are refused, since the driver can only check the tunnel's local address; `verify-ca` with the server's CA works there.
The CA certificate is written to a `ca.pem` file, mode 0600, in a fresh private temporary directory for the life of the connection, and removed on disconnect and on a failed connect.

## What it supports

A statement is sent as written, with positional `?` parameters.
A parameter may be a string, number, bigint, boolean, date, null or byte buffer; an array or other object is refused, since the driver would read an array of small integers as binary bytes (`src/params.ts`).
A page is written into the statement as `OFFSET m ROWS FETCH NEXT n ROWS ONLY`; a non-zero offset the statement cannot take is refused before it is sent.
An interactive transaction runs on a connection of its own, ended by `COMMIT` or `ROLLBACK`; a statement in it is bounded by the query timeout, at which the connection is closed and Db2 rolls the transaction back.
There is no cancel of a running statement and no end of a run's scope (`calls.console` in the manifest).

The tree has one container level, the schema, and lists tables, views, materialized query tables, aliases, sequences, modules with their procedures and functions, and triggers under their table.
A view, materialized query table, routine and trigger have a Source tab.
Inline row edits and test data are offered; a CLOB, DBCLOB or BLOB column is not editable inline, because db2-node writes nothing, and reports no error, for a value bound to such a column declared 32768 bytes or longer.
Migration DDL is written, except a column change, which is declined with a note to write it by hand.

Monitoring offers the overview and the table list: the server's `SERVICE_LEVEL`, the catalog's table and index counts and each user table's catalog row count (`src/monitoring.ts`).
Maintenance offers Run Statistics (`RUNSTATS ... WITH DISTRIBUTION AND DETAILED INDEXES ALL`) and Reorganize Table (`REORG TABLE`) on a table or materialized query table, sent through `CALL SYSPROC.ADMIN_CMD`; a view or any other kind is refused before anything is sent, and the schema always comes from the request, never the session.

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads, with the agent credential given as a user and password pair.
Db2 has no read-only user, so the boundary is the agent user's: it must hold CONNECT and SELECT and nothing that writes (`src/agent-read.ts`).
Before every agent statement, on a connection opened for that statement alone, the package reads the catalog as that user and refuses it, naming the statements that would lift the refusal, when any of these holds:

- a trusted context, enabled or not, names the user as its system authorization ID;
- the user, PUBLIC, its groups or any role it holds has a database or instance authority other than CONNECT;
- they hold a table, column or index privilege other than SELECT, any schema, tablespace or sequence privilege, a role's ADMIN OPTION, pass-through or SETSESSIONUSER;
- they may execute a routine, module or package that is not IBM's, or an IBM function the catalog marks as acting outside the call or modifying data, unless it is on the package's list of functions measured as reading only (`src/reading-functions.ts`);
- they may read a nickname, a view that is not valid, or a view that depends on anything the check does not admit;
- they may read the catalog's distribution statistics or the seven catalog objects that keep each column's second highest and lowest value, `SYSCAT.COLUMNS` among them;
- the database holds a row permission or column mask that is not IBM's.

The statement is then sent as a fullselect inside a derived table bounded one row past the row budget, in a unit of work that is rolled back before the connection closes.
A statement whose end cannot be read, or whose parentheses would close that derived table early, is refused before a connection opens.
A result with a CLOB, DBCLOB, BLOB or XML column is refused before any row is fetched; one past the row or byte budget is refused rather than cut.
Past the statement budget the connection is closed and the call answers a time refusal.
Agent mode composes no estimating plan.
The agent readings are table statistics and health.

## Measured against a live server

The live checks are under `tests/live/`, each with its run instructions in its docblock, and none is part of the package's test run:

- `tests/live/db2-agent-boundary.ts` checks the agent boundary above against a disposable database whose instance owner is DB2INST1, holding the object fixture and the agent user seeded by `tests/fixtures/docker/db2-init/`;
- `tests/live/db2-live-check.ts` checks every surface of the session, and `verify-ca` with a PEM held as text when `DB2_CA_FILE` is set;
- `tests/live/db2-known-issues.ts` reports which known db2-node defects are still present in the installed driver.

The recorded captures under `tests/fixtures/db2/12.1.0.0/agent-boundary/` were taken on `icr.io/db2_community/db2@sha256:feaf79431bedf185b1fc8fcf2ac2ae020be54eb78e774d44bf467da55e63e1e2`, re-recorded by its `run.sh`.
The manifest's `compatibility` names Db2 LUW 12.1.0.0, measured through db2-node 1.0.25.

## Security

The password is never sent in cleartext unless the connection carries `allowInsecureAuth`.
db2-node's TLS library checks a chain against the operating system's trust store and never reads Node.js's, so the manifest states `readsTrustMaterial`, and Studio hands the package the CA certificates it read from the file `NODE_EXTRA_CA_CERTS` names.
In `verify-system`, and in `verify-full` without a CA of its own, the package writes those certificates into the connection's CA file and the driver checks the chain against them and the system trust store; with none, it checks against the system trust store alone.
A connection that carries its own CA is handed none of them, and the package reads neither the variable nor its file itself.
A fresh Db2 database grants PUBLIC privileges the agent check refuses; `tests/fixtures/docker/db2-init/02-agent-principal.sql` shows the grants an agent user needs and the revokes from PUBLIC that a fresh 12.1 database needs before the check admits it.
