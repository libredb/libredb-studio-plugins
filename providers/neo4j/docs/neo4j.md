# Neo4j

`@libredb/provider-neo4j` runs read-only Cypher on a Neo4j 5.26 server over Bolt, through `neo4j-driver-lite`.
Every statement runs in a READ session, and this version refuses every write before it is sent.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server's host; a user name or password written into it is refused. |
| `port` | Default `7687`, Bolt's port. |
| `user` | The Neo4j user. |
| `password` | Its password. |
| `database` | The database statements run on; empty uses the user's home database, read from the server. |

The package builds a direct `bolt` URI from the validated host and port, never from text the user typed, and never a routing `neo4j` URI, which would dial whatever addresses the server's routing table names.
The TLS modes map to the URI's scheme: `disable` to `bolt`, `require` to `bolt+ssc` (any certificate), or to `bolt+s` when the connection's TLS settings store `rejectUnauthorized: true`, and `verify-system`, `verify-ca` and `verify-full` to `bolt+s`, with the connection's CA where `verify-ca` or `verify-full` gives one and the system store otherwise.
A stored `rejectUnauthorized: false` does not weaken a verifying mode (`src/uri.ts`).
The SSH tunnel is offered.

## What it supports

- The editor runs one Cypher statement at a time, after the read policy and the server's classification below, in a READ session, reading at most 500 rows; a result cut there is marked as bounded.
- The rows are read from the server as Studio asks for them (below), so a large result takes no more memory than the page that shows it.
- Cancel aborts the run, which closes its Bolt session, until its last row was read.
- The tree: databases, then labels, relationship types, indexes and constraints; there is no Source tab.
- Monitoring: the overview, sessions, tables and indexes panels.
- Agent mode and MCP's `run_cypher_read` run one statement under the agent boundary below; MCP's metadata tools are offered too.

## Large results

A result that ends within 256 KiB is answered whole; a larger one is answered with that much of it, and the rest is read as Studio asks for its rows (`BoltRun` in `src/bolt-client.ts`).
What the server says at the end of such a result, its row count, whether the 500 rows cut it and which later columns had a value replaced, comes as Studio closes it.
A result closed before its end is stopped at the server, and states no row count, since nobody knows it.

- While rows wait to be read, the package reads nothing more from their connection.
  The server does not wait for that: it makes every record it was asked for and keeps them, 450 MB of its memory for 501 records of 900 KB, measured on 5.26.31.
  So the editor's run asks it for 50 records first, and then for as many as fit into 8 MiB by the average size of the ones that came, at least 50 and no more than the 500 rows still need.
  A result of 500 small rows costs one round trip more than in one batch, and records of 900 KB come by 50.
- Of a record that is known to take more than 1 MiB, by its bytes or by the JSON they become at the least, or to hold more than 65,536 values, map keys counted, a map counted as three and a byte array as three and one more for every 16 bytes, the package reads no more than that until Studio asks for its row, and tells Studio of it before, so that room for it is made first.
  How large it becomes is not known then, so room for 32 MiB is asked for: such rows are read one after another, also those of several people.
  A result that begins with such a row is answered before any of its values is read, so its graph columns do not say that they are.
- A connection that read more than 4 MiB for one statement is closed at the statement's end, and so is one with more than 4 MiB still on its way when the result is closed early.
  The server logs the second as a failed write ("Failed to transmit operation result").
- A connection holds one result, so the pool has 20.
  While 20 results wait to be read, anything else, such as the tree, waits for a connection and fails after the connection timeout with the driver's sentence on the pool.
- A value whose JSON is larger than 1 MiB is replaced by its size, and one nested deeper than 32 levels by a note, each with a warning that names its column.
  Of a record larger than 64 KiB the package reads each value's size before the driver makes objects of it, and drops a value that is too large as its bytes come (`src/record-scan.ts`); its size is then given as `more than` the bytes its JSON takes at the least.
- A path writes a node at every visit, though the server sends it once, so its JSON can take hundreds of times what the path takes in memory.
  The package converts each node and relationship of a path once, and counts a value no further than 32 MiB: a larger one is `more than` that.
- A result of more than 10,000 columns is refused before its first row.
- A row that takes more than 32 MiB as JSON fits no page, so its largest values are replaced by their sizes until it does, of two of one size the later one.
  Before the driver reads a record larger than 64 KiB the same is done by what it takes on the wire, and also where it holds more than 600,000 values, counted in the same way: as objects those can take 130 MB.
- A result the package needs whole, which the tree and the panels read, is refused past 32 MiB, and an agent's past its byte budget, both without reading the rest.
  Its rows wait as JSON text for the last one.

The driver has no place for this: it reads a connection as fast as its bytes come, makes objects of a whole record at once, and asks for the same number of records each time.
So the package brings its own reader of a connection's messages (`src/bolt-messages.ts`), and `patches/neo4j-driver-bolt-connection@6.3.2.patch` has the driver ask its configuration for one, and that reader for the size of each further batch and for the object of each map.
Told of a map's keys one at a time, as the driver tells it, a JavaScript object takes 12 KB for a key such as `1000`; made of all its keys at once, 200 bytes.

## What it refuses

The read policy reads tokens, so a word inside a string, a comment or a backtick name is never read as a keyword, and a denied word is refused wherever it stands as a bare word (write it in backticks to use it as a name).
It refuses, before anything is sent:

- the words of every clause that writes, reaches outside the database, changes the session's database or administers the server: `CREATE`, `MERGE`, `SET`, `DELETE`, `DETACH`, `REMOVE`, `DROP`, `FOREACH`, `LOAD`, `ALTER`, `RENAME`, `GRANT`, `DENY`, `REVOKE`, `START`, `STOP`, `ENABLE`, `TERMINATE`, `USE`, `INSERT`, `DEALLOCATE`, `REALLOCATE`, `DRYRUN`, `IN TRANSACTIONS`, `CONCURRENT TRANSACTIONS`, `ROWS` and `TRANSACTIONS`;
- any procedure or function in the `apoc.` or `gds.` namespace;
- a `CALL` of any procedure but `db.labels`, `db.relationshipTypes`, `db.propertyKeys`, `db.schema.visualization`, `db.schema.nodeTypeProperties`, `db.schema.relTypeProperties`, `db.ping` and `dbms.components`;
- a qualified function that is not one of the built-in dotted functions `SHOW FUNCTIONS` lists on 5.26.31 (`src/profile.ts` names each);
- a `SHOW` form other than the index, constraint, database, procedure and function listings; `SHOW TRANSACTIONS` is not one, since it returns other sessions' query text;
- an `EXPLAIN` or `PROFILE` prefix, parameters, more than one statement, an empty text, text that does not lex, and a unicode escape anywhere.

Then the statement gate sends `EXPLAIN` of the statement and runs it only when the server classifies it a read (`r`), or a schema statement (`s`) that calls an allowed procedure; an allowed `SHOW` form skips the gate on the editor path.
A TLS client certificate is refused in every mode, and a verifying mode through an SSH tunnel is refused, since the certificate would be checked against the tunnel's local address.

## Measured against a live server

`tests/live/neo4j-evidence.ts` drives the package's own Bolt client against a seeded server and writes one capture per statement into `tests/fixtures/neo4j/5.26.31/`; each capture names its image, `neo4j:5.26.31-community@sha256:d9cfe82983d27f5a75b3aaae8f316d04f9a698a3b7f6103a508f7caf8362f255`, captured on 2026-10-03.
The tests replay those captures through `recordedGraphClient` (`tests/helpers/fixtures.ts`), which fails a run no capture answers.
Among them, the `EXPLAIN` captures the statement gate reads classify `LOAD CSV` and `TERMINATE TRANSACTIONS` as reads (`r`) and `dbms.components()` as `s`.
`tests/live/neo4j-agent-captures.ts`, run by `tests/fixtures/neo4j/5.26.31/agent-boundary/run.sh`, records what each agent principal is answered on `neo4j:5.26.31-enterprise@sha256:02d30e0a80f0aaed71cfdfaa85c8ea01cf44aacd55510d4a2b4a53f9f1a2e1ad`, the same image with a test extension, and the community image with every database read-only; `tests/unit/agent-read.test.ts` holds the agent path over them.
Those captures record a `reader` user, with PUBLIC still holding `LOAD ON ALL DATA`, reading a `file:///` file with `LOAD CSV` in a READ session, and fetching the server's own HTTP port, whose page then failed to parse as CSV.

`tests/live/neo4j-large-result-live.ts`, on `neo4j:5.26.31-community`, reads large results through the package's record and the SDK's own pump, under Bun and under Node with an old space of 256 MiB.
It asserts that a list of 20,000,000 numbers is answered with its size, that a page of 32 MiB of 500 texts of 900 KB is read and the rest is not, that all 500 come a batch at a time with their count, that a row of 100 such texts keeps its first 37, that a row of 33 of them is told before it is read, that a cancel ends a run whose rows wait, that a failure after 30 rows is the statement's own, that the tree is read while ten results wait, and that no transaction is left after any of them.

## Security notes

- The read policy is the boundary of the editor, and the statement gate and the READ session stand behind it: the server classifies `LOAD CSV` and `TERMINATE TRANSACTIONS` as reads, and a READ session does not stop a `LOAD CSV`, so the policy's denied words are what stop them.
- The manifest states `writeReach` none: the package refuses every write whatever the connection's read-only flag says, and offers no object edit and no maintenance.
- Agent mode and MCP's read run only on Enterprise Edition, as a user the server proves before every statement, with no verdict kept from the open: `dbms.components()` must name Enterprise at a version whose built-in routines the package pins, every granted privilege must be a read, LOAD must not be granted unless a role is DENIED `LOAD ON ALL DATA`, and every procedure and function the user can execute must be a pinned built-in.
  So an administrator, a user that writes or loads, a server with an extension the user can run, and Community Edition, which has no roles, are refused.
  An operator gives the agent's user a read role and revokes PUBLIC's LOAD (`REVOKE GRANT LOAD ON ALL DATA FROM PUBLIC`), or denies it LOAD.
- An agent statement is one statement of the read policy with no comment and no carriage return, since 5.26.31 ends a `//` comment at a lone carriage return; the gate classifies its `SHOW` forms too, so the database forms are refused there; a result past the row or byte budget is refused, never cut.
- The package dials Bolt through the driver, not through Studio's socket egress service, so Studio's opt-in private-address guard does not cover Neo4j, and the read policy does not narrow which host and port a connection names.
