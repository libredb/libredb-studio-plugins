# Redis

`@libredb/provider-redis` connects LibreDB Studio to a Redis server, standalone or behind Sentinel, through the ioredis driver (6.1.1, patched by `patches/ioredis@6.1.1.patch`).
The manifest also lists Valkey, DragonflyDB, KeyDB and Garnet as products of the `redis` engine, each with the one version it was tested at.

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
- The object tree: the numbered databases, the key patterns a bounded `SCAN` groups by `:`, and the function libraries `FUNCTION LIST` names.
- The key browser: a `SCAN` walk with a glob pattern, 500 keys per page by default and at most 1000.
- A function library's Lua source, and its edit, applied as `FUNCTION LOAD REPLACE`.
  The apply reads the library again first and refuses to write over a library that changed; `REPLACE` deletes every function the new body does not register again, and each plan names what the library registers now.
- Monitoring: the overview, performance, slow queries, active sessions and storage panels.
  The tables and indexes panels are not offered.
- Maintenance: Server Info, which runs `INFO`.
- The editor asks for confirmation before a command the manifest's confirmation list names, such as `DEL`, `FLUSHALL`, `SET`, `EVAL`, `CONFIG SET` or `SHUTDOWN`.
- Agent mode (MCP) reads metadata only, under the agent read-only profile: see below.

The manifest's write reach is `open`: the console, object edit and maintenance paths can change the server.

## What it refuses

Before anything is sent:

- A Standalone connection that sets a Sentinel field, and a Sentinel connection that sets Host or Port.
- A Deployment other than Standalone or Sentinel, a node list in any other spelling than the one above, and a sentinel port outside 1 to 65535.
- A Sentinel connection through an SSH tunnel, since a tunnel forwards one address and the master's is reported by the sentinels.
- A Database that is not a number.
- A text holding more than one command.
- On the console, commands that would change the shared connection every user of a stored connection runs on: `SELECT`, `RESET`, `AUTH`, `HELLO` and `READWRITE`; `QUIT`, `SUBSCRIBE`, `PSUBSCRIBE`, `SSUBSCRIBE`, `MONITOR` and `CLIENT REPLY`; and the blocking `BLPOP`, `BRPOP`, `BRPOPLPUSH`, `BLMOVE`, `BLMOVEM`, `BLMPOP`, `BZPOPMIN`, `BZPOPMAX`, `BZMPOP`, `BZMOVE`, `WAIT`, `WAITAOF`, and `XREAD` or `XREADGROUP` with `BLOCK` (`src/shared-connection.ts`).
- Table DDL: keys are not tables.

### Agent read-only profile

The profile needs an ACL user of the agent's own: a connection that names no user, or names `default`, is refused before anything is sent.
At the open, and again before every agent command on that command's own connection, the server must prove the user reads only (`src/read-only-proof.ts`):

- `HELLO 2` must answer exactly the fields Redis 8.10.2 and Valkey 9.1.2 answer, name `redis` or `valkey`, and report the `standalone` mode.
  A cluster, Dragonfly (which adds `dfly_version`) and any other server are refused.
- Fifteen no-op write probes, against a key, parameter, library and script that do not exist, must each be refused as a command the user does not hold: `DEL`, `UNLINK`, `SET`, `EXPIRE`, `HDEL`, `LREM`, `SREM`, `ZREM`, `XDEL`, `MOVE`, `RESTORE`, `CONFIG SET`, `EVALSHA`, `FUNCTION DELETE` and `SPUBLISH`.
  A user refused only because the key or channel is outside its patterns is refused the profile.

An agent command must be one of a closed table (`src/agent-statement.ts`): `DBSIZE`, and for one key `TYPE`, `EXISTS`, `TTL`, `PTTL`, `STRLEN`, `LLEN`, `HLEN`, `SCARD`, `ZCARD`, `XLEN`, `OBJECT ENCODING` and `MEMORY USAGE` (with `SAMPLES` 1 to 5).
A command is at most 4096 characters, one line, and a key at most 1024 characters.
Every answer is projected to counts, types, flags and sizes, and never names the key (`src/metadata-read.ts`).
Under the profile the console, the tree's key and library names and object edit are refused; key names count as stored values.
The probes cannot name every write, so a user granted a write they leave out passes the proof; the closed table stays the boundary on top of it.

## Measured against a live server

- `tests/live/nested-reply-live.ts` runs `redis:8.10.2` in Docker and checks that a Lua table nested 1000 and 7990 levels deep, returned through the console, fails its command with a named error rather than crashing, and that a `PING` after it answers.
- `tests/live/redis-mcp-read.ts`, run by hand against a built Studio and a server its setup names as `redis:8.10.2`, checks the agent's MCP path: each read of the closed table answers one row that never names its key; writes, key listings, value reads, `INFO`, `SELECT`, scripts and a second command are refused; a connection naming no user, `default`, a full user or a reader granted `+del` is refused at the open; a `~app:*` reader is refused a key outside its pattern in the same words whether it exists or not; a read past `timeout_ms` is answered as the timeout; and every key, value, TTL, ACL user and function library is unchanged after the run.
- `tests/live/agent-boundary-probe.ts` records what the server answers every principal the agent profile may meet, run by `tests/fixtures/8.10.2/agent-boundary/run.sh` against a digest-pinned `redis:8.10.2` and by `tests/fixtures/valkey-9.1.2/agent-boundary/run.sh` against a digest-pinned `valkey/valkey:9.1.2`; the unit tests replay those captures.

## Security notes

- The master's password is never sent to a sentinel, an empty Sentinel password sends the sentinels none, and the sentinel list is never extended by what a sentinel reports, so the sentinels' password reaches only hosts the connection names.
- The agent proof checks the server's `HELLO` mode but not its role, so during a failover an agent read may be answered by a node the sentinels no longer name as master.
- In the slow log panel of an agent-mode session, an entry carries the command name and its argument count, never an argument.
- The query event log's redacted form keeps what the package's redaction reader returns: the command name and a `?` for each argument (`src/redaction.ts`).
- The confirmation reader refuses a text holding a second command before anything is sent, and the language sets no bound on a statement's size.
