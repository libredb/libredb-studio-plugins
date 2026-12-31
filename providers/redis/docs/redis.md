# Redis

`@libredb/provider-redis` connects LibreDB Studio to a Redis server, standalone or behind Sentinel, through the ioredis driver (6.2.0, patched by `patches/ioredis@6.2.0.patch`).
The manifest also lists Valkey, DragonflyDB, KeyDB, Garnet, FalkorDB, Redict and Kvrocks as products of the `redis` engine, each with the one version it was tested at.

## Connection fields

- Deployment (`topology`): Standalone or Sentinel; a connection that names none is Standalone.
- Host (`host`) and Port (`port`): the one server a Standalone connection dials.
  Host is required; Port is 6379 where none is given.
- Master name (`masterName`): the group the sentinels monitor, as in their `sentinel monitor` line.
  One word of at most 256 characters, required in Sentinel mode.
- Sentinel nodes (`sentinelNodes`): every sentinel as `host:port`, joined by single commas without spaces, at most 16, for example `sentinel-0:26379,sentinel-1:26379` or `[::1]:26379`.
  Required in Sentinel mode.
- Sentinel user (`sentinelUser`) and Sentinel password (`sentinelPassword`): the sentinels' own login, where they require one.
- User (`user`): the Redis ACL user.
  Left empty, the driver sends a one-argument `AUTH`, which the server resolves as `default`.
- Password (`password`): the server's password, sent only to the server, never to a sentinel.
- Database (`database`): the numbered database the session is in.
  Empty means 0; anything that is not digits is refused.

A `redis://` or `rediss://` URL can be pasted; `rediss://` sets TLS to `require`.
The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`require` encrypts without checking the certificate; every other mode verifies it, `verify-system` against the runtime's own trust store.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
An SSH tunnel is offered for a Standalone connection; through a tunnel the certificate is checked against the far end's host, not the local forward.

### Sentinel

Sentinel mode asks the listed sentinels for the group's master on every connect, so Host and Port are not used.
Only the listed sentinels are dialled, never one a sentinel reports.
The master's address is the one the sentinels report, and it must be reachable from Studio's server; it is not rewritten.
The one SSL / TLS panel covers both the sentinels and the master, and with a verifying mode the master's certificate is checked against the address the sentinels report.
A pass over the list ends within the open's wait: the wait is split into equal shares, one for each sentinel's dial, one for each sentinel's answer and one for the master's dial.
After a failover, the session's next command reaches the master the sentinels name then.
While no reachable master is named, a call fails naming the master group, with the driver's words as its last error.

## What it supports

- The console runs one command per run, as a plain command line or as a JSON command (`{ "command": "GET", "args": ["key"] }`), and ends a `MULTI` a run left open.
- A reply is read from the server as Studio asks for its rows (`src/run-reply.ts`), so a large one takes no more memory than the page that shows it.
  One that ends within 256 KiB and 10,000 rows is answered whole; of a larger one the server keeps what nobody has asked for yet, and the count shown is the whole reply's.
  A row of 1 MiB and more is read only once a page has made room for it.
  The columns of an `XRANGE` or `XREVRANGE` are the fields of its first entries, and a field that only a later entry has comes as a column of its own after them.
- The object tree: the numbered databases, the key patterns a bounded `SCAN` groups by `:`, and the function libraries `FUNCTION LIST` names.
  The number of databases is the setting `databases`, or `redis-databases` on Kvrocks, where 0 means that every number names the same keys, so the session's own database is listed alone.
- The key browser: a `SCAN` walk with a glob pattern, 500 keys per page by default and at most 1000.
- A function library's Lua source, and its edit, applied as `FUNCTION LOAD REPLACE`.
  The apply reads the library again first and refuses to write over a library that changed; `REPLACE` deletes every function the new body does not register again, and each plan names what the library registers now.
- Monitoring: the overview, performance, slow queries, active sessions and storage panels.
  The tables and indexes panels are not offered.
- Maintenance: Server Info, which runs `INFO`.
- The editor asks for confirmation before a command the manifest's confirmation list names, such as `DEL`, `FLUSHALL`, `SET`, `EVAL`, `CONFIG SET` or `SHUTDOWN`.
- Agent mode (MCP) reads metadata only, under the agent read-only profile: see below.

The manifest's write reach is `open`: the console, object edit and maintenance paths can change the server.

## Connections

A session has one connection for what the package asks for itself: the object tree, the key browser, the panels and object edits.
Beside it each run of the console has a connection of its own from its command to the end of its reply (`src/run-connections.ts`), so a reply that waits for its reader, or a command the server takes long over, keeps no other run waiting.
There are at most 10 of these for a session, so a session holds up to 11 connections, and one more while the tree or the key browser reads another database.
A run past the tenth waits in line within its own time.
A run's connection is used by the runs after it, is closed after 30 seconds without one, and is never opened again by itself: after a restart or a failover the next run opens another.
It is closed as well once it has read 4 MiB, since the kernel keeps a receive buffer of up to 32 MiB for such a connection, which counts as Studio's memory; and a reply whose page is full is read to its end only below that.

What a command sets on its connection, such as `CLIENT SETNAME`, holds for the runs that happen to use that connection and for no other.
A `MULTI` left open is kept for the call scope that opened it: no other run meets it, and the end of the scope discards it.
The keys a `WATCH` names are watched in the same way until the scope ends.
The console runs one command per run, so a `WATCH` typed there guards nothing, as its answer says; a script sent with `EVAL` reads and writes its keys in one step.
Where the connection of either was closed meanwhile, the next run of the scope is refused, since it would run outside of the `MULTI`, or unguarded.
A run outside a scope that leaves one of them open closes its connection.

A server makes a reply whole before it sends it, and holds what Studio has not read yet in the connection's output buffer, in its own memory.
Redis sets no limit on that buffer for normal clients, and none on how long a client may be idle.
Where `client-output-buffer-limit normal` or `timeout` sets one, the server closes the connection of a reply that waits past it, and the run fails with `Connection is closed.`; ask for less at once there, or raise the limit.
A server that sends a reply no command waits for has its connection closed, since the next answer could belong to either.

Every reply the package reads for itself, and each agent command's, is held whole, up to 16 MiB with 128 bytes counted for each value beside its own (`src/resp.ts`).
A larger one is read past and its read fails, and the connection answers the next.

### The patch of ioredis

`patches/ioredis@6.2.0.patch` changes three files of ioredis:

- `built/DataHandler.js`: a client may bring its own reply decoder, in an option named `createReplyDecoder`. The package's own (`src/resp.ts`) reads RESP2 value by value, where ioredis's answers a reply once all of it is in memory.
- `built/Redis.js`: the socket keeps an error listener for its whole life, and an error the socket survives, or a TLS error that destroyed it, fails the commands in flight.
- `built/redis/event_handler.js`: a closed connection fails at once the commands that will not be sent again.

## What it refuses

Before anything is sent:

- A Standalone connection that sets a Sentinel field, and a Sentinel connection that sets Host or Port.
- A Deployment other than Standalone or Sentinel, a node list in any other spelling than the one above, and a sentinel port outside 1 to 65535.
- A Sentinel connection through an SSH tunnel, since a tunnel forwards one address and the master's is reported by the sentinels.
- A Database that is not a number.
- A text holding more than one command.
- On the console, commands that would change a connection other runs of the stored connection use after it: `SELECT`, `RESET`, `AUTH`, `HELLO` and `READWRITE`; `QUIT`, `SUBSCRIBE`, `PSUBSCRIBE`, `SSUBSCRIBE`, `MONITOR` and `CLIENT REPLY`; and the blocking `BLPOP`, `BRPOP`, `BRPOPLPUSH`, `BLMOVE`, `BLMOVEM`, `BLMPOP`, `BZPOPMIN`, `BZPOPMAX`, `BZMPOP`, `BZMOVE`, `WAIT`, `WAITAOF`, and `XREAD` or `XREADGROUP` with `BLOCK` (`src/shared-connection.ts`).
- Table DDL: keys are not tables.

After it was sent:

- A row that takes more than 32 MiB in the answer, which is the most a page holds: a value, or a list inside a list as its JSON, where a control character takes six bytes.
  An entry of a stream is held whole before it is a row, so each of its fields and values counts 128 bytes beside its own.
  The command has run, and the refusal says how to ask for less, such as a part of a value with `GETRANGE`.

### Agent read-only profile

The profile needs an ACL user of the agent's own: a connection that names no user, or names `default`, is refused before anything is sent.
At the open, and again before every agent command on that command's own connection, the server must prove the user reads only (`src/read-only-proof.ts`):

- `HELLO 2` must answer exactly the fields Redis 8.10.2 and Valkey 9.1.2 answer, name `redis` or `valkey`, and report the `standalone` mode.
  A cluster, Dragonfly (which adds `dfly_version`), Redict (which names itself `redict`) and any other server are refused.
  Kvrocks has no ACL users, so no connection to it can name the user the profile needs.
- Fifteen no-op write probes, against a key, parameter, library and script that do not exist, must each be refused as a command the user does not hold: `DEL`, `UNLINK`, `SET`, `EXPIRE`, `HDEL`, `LREM`, `SREM`, `ZREM`, `XDEL`, `MOVE`, `RESTORE`, `CONFIG SET`, `EVALSHA`, `FUNCTION DELETE` and `SPUBLISH`.
  A user refused only because the key or channel is outside its patterns is refused the profile.

An agent command must be one of a closed table (`src/agent-statement.ts`): `DBSIZE`, and for one key `TYPE`, `EXISTS`, `TTL`, `PTTL`, `STRLEN`, `LLEN`, `HLEN`, `SCARD`, `ZCARD`, `XLEN`, `OBJECT ENCODING` and `MEMORY USAGE` (with `SAMPLES` 1 to 5).
A command is at most 4096 characters, one line, and a key at most 1024 characters.
Every answer is projected to counts, types, flags and sizes, and never names the key (`src/metadata-read.ts`).
Under the profile the console, the tree's key and library names and object edit are refused; key names count as stored values.
The probes cannot name every write, so a user granted a write they leave out passes the proof; the closed table stays the boundary on top of it.

## Measured against a live server

- `tests/live/redis-large-result-live.ts` starts `redis:8.10.2` and then `valkey/valkey:9.1.2` in Docker and runs under Node with an old space of 256 MiB: a `GET` of 400 MiB is refused and one of 30 MiB answered, also of a text with a letter outside Latin-1, a list inside a list is answered as its JSON and refused where that is larger than a page, an `LRANGE` of a million items, an `HGETALL` of 500,000 fields and an `XRANGE` of 100 MB are read a page at a time, a reply that waits five seconds keeps no other run and no tree read waiting, a `MULTI` left open is rolled back with its scope, a cancel ends a reply that waits, and twenty commands one after another leave the server as many connections as it had.
- `tests/live/nested-reply-live.ts` runs `redis:8.10.2` in Docker and checks that a Lua table nested 1000 and 7990 levels deep, returned through the console, is answered as its JSON, and that a `PING` after it answers.
- `tests/live/redis-mcp-read.ts`, run by hand against a built Studio and a server its setup names as `redis:8.10.2`, checks the agent's MCP path: each read of the closed table answers one row that never names its key; writes, key listings, value reads, `INFO`, `SELECT`, scripts and a second command are refused; a connection naming no user, `default`, a full user or a reader granted `+del` is refused at the open; a `~app:*` reader is refused a key outside its pattern in the same words whether it exists or not; a read past `timeout_ms` is answered as the timeout; and every key, value, TTL, ACL user and function library is unchanged after the run.
- `tests/live/agent-boundary-probe.ts` records what the server answers every principal the agent profile may meet, run by `tests/fixtures/8.10.2/agent-boundary/run.sh` against a digest-pinned `redis:8.10.2` and by `tests/fixtures/valkey-9.1.2/agent-boundary/run.sh` against a digest-pinned `valkey/valkey:9.1.2`; the unit tests replay those captures.

## Security notes

- The master's password is never sent to a sentinel, an empty Sentinel password sends the sentinels none, and the sentinel list is never extended by what a sentinel reports, so the sentinels' password reaches only hosts the connection names.
- The agent proof checks the server's `HELLO` mode but not its role, so during a failover an agent read may be answered by a node the sentinels no longer name as master.
- In the slow log panel of an agent-mode session, an entry carries the command name and its argument count, never an argument.
- The query event log's redacted form keeps what the package's redaction reader returns: the command name and a `?` for each argument (`src/redaction.ts`).
- The confirmation reader refuses a text holding a second command before anything is sent, and the language sets no bound on a statement's size.
