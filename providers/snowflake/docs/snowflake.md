# Snowflake

`@libredb/provider-snowflake` connects to a Snowflake account over the SQL API v2 at `https://<account host>:443`.
Every statement is submitted asynchronously to `/api/v2/statements`, polled until it ends, and its result partitions are read one at a time.

## Connection fields

| Label | Key | What it does |
|---|---|---|
| Account | `host` | An account identifier such as `myorg-myaccount`, its host under `snowflakecomputing.com` or `snowflakecomputing.cn`, its `https://` URL on port 443, or a Snowsight URL; the manifest's `hostReading` states each form and the host it names. Required. |
| User | `user` | The user's login name. Required. |
| Sign-in | `authMethod` | `keypair` (Key pair) or `pat` (Programmatic access token); absent reads as `keypair`. |
| Private key | `privateKey` | The private key's PEM text, shown for Key pair; Studio reads no key file. Required for Key pair. |
| Passphrase | `privateKeyPassphrase` | Only for an encrypted key; a trailing line break is removed. |
| Access token | `password` | The programmatic access token, shown for the token sign-in. Required for it. |
| Warehouse | `warehouse` | Empty uses the user's default warehouse. Queries need one; browsing does not. |
| Database | `database` | Opened first in the tree, and the default for unqualified names. |
| Schema | `schema` | The default schema for unqualified names. |
| Role | `role` | Every statement runs as this role. Required. |

The name fields are read without the whitespace around them.
A `jdbc:snowflake://` or `snowflake://` URL is read by Paste URL, not by the Account field.
Each required field is checked before any socket, in the order Account, User, Sign-in, the credential, Role, and a seed entry gets the same checks at load.
The open sends the connect statement and a role check, both of which need no running warehouse; a role other than the configured one fails the open.
What either answer says is wrong (a database, schema or warehouse Snowflake does not resolve for the role, active secondary roles) is kept as a caution that Test Connection shows.
TLS modes are not offered: every request is HTTPS with the certificate verified against the account host.
The SSH tunnel is not offered, since the driver reaches the account's hosts over HTTPS and a tunnel forwards one address.

## What it supports

- The editor's execute, with Cancel by run id; each statement is tagged in `QUERY_HISTORY` (`libredb-studio:editor`, and a tag of its own for each kind of read Studio makes).
- Results are kept up to 100,000 rows and 16 MiB of decoded text across all partitions; a result past either is cut, with a warning, and marked as bounded.
- A statement that sets a session value, creates a temporary object or calls `LAST_QUERY_ID()` runs, with a warning that the next statement runs in another session.
- The tree: databases, then schemas, then tables, views, streams, tasks, sequences, stages, file formats, pipes, functions and procedures; the Source tab reads a view's stored text and every other kind through `GET_DDL`.
- Every monitoring panel; the warehouse panels read nothing on a suspended warehouse and do not start it, storage answers that it needs ACCOUNTADMIN, and indexes exist only on hybrid tables.
- Test Connection's check returns the cautions the open kept, and sends nothing.
- MCP exposes the connection to the metadata tools only; the manifest grants no statement read and no agent execution.

## What it refuses

- Bound parameters: write the value in the statement.
- `USE`, which the SQL API does not run: set Database, Schema, Warehouse or Role on the connection, or qualify names.
- A transaction-control statement alone (`BEGIN`, `COMMIT`, `ROLLBACK` and their forms), since each statement runs in its own session; a whole transaction runs inside one `EXECUTE IMMEDIATE $$ ... $$` block.
- A private key larger than 16 KiB, a public key, a certificate, more than one PEM block, a key that is not RSA, an RSA key under 2048 or over 4096 bits, and an encrypted key whose scheme is not PBES2 with PBKDF2 or scrypt and AES-CBC, or whose cost is past the package's ceiling.
- An access token longer than 4,096 characters, one with a space, a line break or a non-ASCII character, and a key-pair JWT pasted as a token.
- With the token sign-in, a session whose `CURRENT_USER()` is not the configured User.
- A first answer larger than 24 MiB is read again as a stream and cut at the budget; it is refused only when its result metadata does not fit in that read.
- A statement handle that is not a UUID, and a status link outside this account's statements, which is never followed.
- An open handed no socket egress service.

## Measured against a live server

`tests/live/snowflake-evidence.ts` is a hand-run harness that sends raw `node:https` requests, with no provider code, to a trial account and records each exchange, scrubbed, in `tests/fixtures/snowflake/trial-2026-10-12-v10.37.100/`.
Snowflake is a service with no pinned version: the capture is of `CURRENT_VERSION()` 10.37.100, Enterprise edition, AWS EU_CENTRAL_2, on 2026-10-12, as the capture's `manifest.json` records.
`tests/integration/snowflake-provider.test.ts` replays those captures through the package and asserts, among others:

- a key-pair connect sends `SHOW WAREHOUSES LIKE` and the role check, and the token connect sends the token as the bearer;
- Snowflake's 390144 (key pair refused) and 390186 (a role the user does not hold, at HTTP 400 on the connect submit) each map to their own sentence;
- a role-restricted token with another configured role is refused at connect, and nothing after it is sent;
- a result in two partitions, 8,192 rows inline and 8,200 rows in a gzipped second partition, is read whole;
- each type of the captured type table decodes, and a cancel sends one cancel by statement handle.

Cases the test marks BUILT are shaped by hand where the account could not produce them, and are not measurements.

## Security notes

- Every socket of the package dials through the call's socket egress service, which resolves the account host, so Studio's address policy (the opt-in `DB_HTTP_BLOCK_PRIVATE_HOSTS` guard) covers Snowflake; an open with no service is refused before any socket.
- The API origin is built by the package from the Account field's reading, so neither a connection nor a paste can point the bearer token at another host; every request path is built on that one origin.
- Server text passes through the package's scrub before a sentence is built from it: text that holds the token, the passphrase or a JWT still in use is withheld whole, and a server message is cut at 2,000 characters.
- A server text longer than 65,536 characters is left out, and a sentence that says so stands in its place.
- A key-pair JWT lives 900 seconds and is reused for 600.
