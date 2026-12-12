# Oxia

`@libredb/provider-oxia` connects LibreDB Studio to one Oxia namespace, read-only, over Oxia's gRPC client API.
Its client is the package's own (`src/grpc-client.ts`), on grpc-js through the SDK's gRPC entry, with a stub built from the vendored Oxia client proto and gRPC health proto (`src/proto/`), filtered to `GetShardAssignments`, `Read`, `List`, `RangeScan` and the health check `Check`.

It writes nothing from the console, the tree, the Keys panel or the agent: the stub holds no write method.
It reads no key under `__oxia/`, Oxia's own records.

## Connection fields

- Host (`host`) and Port (`port`): the server's client API, port 6648 by default.
- Token (`password`): an OIDC token, sent as `authorization: Bearer <token>` on every call, health included; empty for a server without authentication.
  Only letters, digits and `. _ ~ + / = -` are accepted, with nothing trimmed.
- Namespace (`database`): empty means `default`, the only namespace of a standalone server; names are case sensitive.
- Data servers (`dataServers`): only for a cluster whose shard map advertises other addresses: every data server's public address as `host:port`, separated by commas or spaces, at most 64.
  A wildcard is refused, naming the entry by its position, never by its text.
- The consent box (`allowInsecureAuth`), which the manifest gives no label of its own: ticked, it allows the token in cleartext to a host that is not this machine, and to every data server.

A User is refused by the manifest: Oxia has no user name.
The manifest warns about a token that declares no expiry, since Oxia has no authorization and such a token reads and writes every namespace.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`, applied to the endpoint and to every data server alike and never retried weaker.
`require` encrypts without checking the certificate, and every `verify-` mode checks it.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (the SDK's `readGrpcTlsPanel`, which `src/connection-options.ts` calls).
A channel that checks verifies its own host: the endpoint's certificate must name the host typed, and a leader's must name that leader's advertised host.
An SSH tunnel is offered: the package dials the tunnel's local end, and checks the certificate and the plaintext rule against the far end.
A tunnel together with Data servers is refused before any socket, since the data servers would be dialled outside it.

## What it supports

The manifest lists Oxia 0.16.10 and 0.17.1, each tested at a pinned image digest.

- The console: one `oxia client` read per run, with `oxia client` or `oxia` before it stripped, read as shell words with `#` comments by the package's parser (`src/cli/commands.ts`).
  The reads are `get`, `list` (`ls`) and `range-scan` (`scan`), with the flags `oxia client` takes for them; `--prefix` and `--limit` are Studio's own.
  `list` answers 500 keys by default and `range-scan` 100 records, and both refuse `--limit` above 500.
- A `range-scan` that reaches the 16 MiB receive cap or the run's 8 MiB budget ends as a result holding the rows read and a notice.
- Cancel ends every stream of the run.
- The tree lists the namespace's shards; a shard's Source tab shows its id, hash range, leader and the namespace's key order.
- The Keys panel walks keys 500 per page by default, at most 1000, in the namespace's own key order, with an opaque cursor and an optional prefix; Oxia publishes no key count, so no total is shown.
- A key's Source tab shows its value and its version; every 64-bit integer Oxia sends is shown as its exact decimal string.
- An Oxia namespace sorts keys in hierarchical or natural order, and no server reports which, so the package probes it on the first walk and keeps the verdict (`src/order.ts`).
- Health reads the shard map afresh, runs the dial policy over every leader and asks the gRPC health check, within at most 5 s.
  No monitoring panel is offered.
- Generate Command and a tree click write one read command (`src/generators.ts`).

### Agent mode

Agent mode reads metadata only, over a closed table (`src/cli/agent-statement.ts`): `shards` (the namespace's shard and leader counts), `get <key>` (that key's existence, version, modification count, times, value size and whether it is ephemeral, never its value), and `list` (the count of every key in the namespace).
A count over a range or prefix is refused, since narrower counts would spell out key names, and an answer past the row or byte budget is refused, never cut.
The manifest does not declare Oxia exposable to MCP, so no MCP tool reads it.

## What it refuses

Before any call:

- A write verb (`put`, `delete`, `del`, `delete-range`), naming the read-only mode while it holds; a streaming verb (`notifications`, `sequence-updates`); any other `oxia` command; a pipe, a redirect or a second command; a flag given twice; and a global flag that names another address or namespace.
- A key under `__oxia/`, at the parser and again at the client (`src/grpc-client.ts`), and an index name starting with `__oxia`.
- A word holding U+0000, and a command over 65,536 bytes of UTF-8.
- A token without TLS to a host that is not a loopback address, unless an SSH tunnel carries the connection or the consent box is ticked (`src/plaintext.ts`).
- A leader the dial policy does not admit: the operation fails before any call on it (below).
- A Keys panel cursor cut under the other key order, or one the package did not write.

## Measured against a live server

- `tests/live/oxia-live.ts` drives a built Studio over its HTTP routes against the fixture servers `oxia` and `oxia-auth` of `tests/fixtures/docker/README.md`, both `oxia/oxia:0.16.10`.
  It checks Test Connection on the open server, on a port with nothing on it and with a Data servers pattern (refused, the pattern not repeated); the console's reads and aliases on the seeded keys, a write verb and an internal key refused; the tree's shards, a key's Source, the Keys panel walked to its end and by prefix, and health; on `oxia-auth`, Test Connection over TLS with the fixture's token, and refused with no token and with a token whose signature the server refuses; and that MCP's `tools/list` offers no Oxia tool.
  It reads the key count and two records before the first check and after the last, and fails on any difference.
  When Studio runs with `DB_HTTP_BLOCK_PRIVATE_HOSTS=true`, it checks instead that Test Connection to the server's private address is refused.
- `tests/live/oxia-agent-boundary.ts`, run by `tests/fixtures/oxia/0.18.0/agent-boundary/run.sh` against two digest-pinned `oxia/oxia:0.18.0` servers, one open and one with OIDC, records what the server does with each call the agent's table sends or refuses; the unit tests replay those captures.

## Security notes

- Oxia has no authorization: a token that authenticates reads and writes every namespace, and a standalone server has no authentication.
  Studio's read-only mode on Oxia is a property of what the package sends, a stub with no write method, never of the token.
- The server decides where reads go, since each shard's leader is an address its shard map names, and the token goes to every leader dialled.
  So a leader is dialled only when it is byte for byte the authority the bootstrap call was sent to, or an exact entry of Data servers (`admitLeaders` in `src/connection-options.ts`); any other leader fails the operation before any call on it, and the token never reaches it.
  Every admitted leader gets the connection's TLS mode, CA and client pair, with its own host as TLS identity, and the plaintext-token rule.
- Every channel, the endpoint's and each admitted leader's, dials through the call's socket egress service (`src/egress.ts`), so Studio's private-address guard checks each address before any socket; a call without the service dials nothing.
- Studio's confirmation gate reads each console command on the server with the package's confirmation reader (`src/confirmation.ts`), which runs the console's own parser with no connection: a command it refuses is refused before anything is sent, and the parser refuses it again before any call.
- The read-only mode, whether set on the connection, a seed or an agent execution profile, is kept whatever its source, because the package sends no write at all.
- When the server refuses a token, the package reads only the start of the server's reason against a closed list and words each cause itself (`src/error-table.ts`).
