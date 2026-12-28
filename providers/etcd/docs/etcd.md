# etcd

The `etcd` engine connects LibreDB Studio to an etcd v3 cluster over its gRPC API.
`@libredb/provider-etcd` serves it with its own gRPC client over the SDK's gRPC channel and a vendored copy of etcd's `.proto` files (`src/proto/`); the editor takes a subset of `etcdctl` command lines.

## Connection

The fields are `host`, `port`, `user` and `password`; the port defaults to 2379.
`host` is a name or address only, never a URL; one connection is one cluster, and no database is read.
The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`, read by the SDK's gRPC TLS panel reader; a client certificate may be set under SSL / TLS.
`require` encrypts without checking the certificate, and the `verify-` modes check it unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
Through an SSH tunnel the certificate is checked against the far end, never `127.0.0.1` (`src/connection-options.ts`).

There are three ways to sign in:

- a `user` and `password` together, only over TLS, since etcd receives the password and then a token on every call; one without the other, or either one without TLS, is refused;
- a client certificate alone, whose subject Common Name etcd reads as the user when the server runs with `--client-cert-auth`;
- nothing, for a server with authentication off.

A user or password holding a line break or a NUL character is refused rather than trimmed.
A field of the wrong type is refused by name, never quoting its value.
A seed entry opted into MCP whose effective MCP principal is `root` is refused when Studio loads the seed file (`src/seed-check.ts`).

## What it supports

The editor runs one `etcdctl` command per run, read by the package's own lexer and parser with etcdctl v3.7.2's spellings (`src/lexer.ts`, `src/commands.ts`):
`get`, `put`, `del`, `txn`, `watch`, `lease grant`, `lease revoke`, `lease timetolive`, `lease list`, `lease keep-alive`, `member list`, `endpoint status`, `endpoint health`, `alarm list`, `auth status`, `user list`, `user get`, `role list` and `role get`.
A `watch` returns its events when its bounded window closes.
A write asks for confirmation through Studio's gate, which reads the command with the same parser the console runs (`src/confirmation.ts`, `src/guard.ts`): one click for a write, and typed confirmation for a destructive one, a `del` over a range, a prefix or `--from-key`, a `lease revoke`, or a `txn` holding such a `del`.
On a read-only connection a write is refused in place of that question, and on every connection so is one that reaches a Kubernetes storage prefix or `compact_rev_key`, where Studio tells the package's confirmation reader the connection; an older Studio asks first, and the write is refused when it runs.
A read or a watch in flight can be cancelled; a write already sent cannot, and its cancel answers false.
There is no transaction outside etcd's own `txn`.

The tree groups keys into key prefixes and lists members, leases, users and roles, each with a JSON Source.
A key's value can be edited from its Source.
A key's value can be saved as a file, byte for byte, in a Studio that offers it (`src/content.ts`).
The file takes the key's last segment as its name, and an empty value gives an empty file.
etcd has no ranged read of a value, so each range of at most 4 MiB reads the whole value and cuts the range from it; a value past the 16 MiB receive cap is refused.
Every range is read at the revision the save began with, the key's `mod_revision`, so a key written or deleted meanwhile still gives the value it held then.
Where etcd has compacted that revision, the save goes on only if the key has not changed since, and is refused as changed otherwise.
A file can be put under a key, byte for byte, in a Studio that offers it (`src/upload.ts`), on a connection that is not read-only.
Studio says first what the key holds, and the file is written by one `txn` that compares the key's `mod_revision`, so a key written, deleted or made after that look is not overwritten.
The value it replaces stays readable at its last revision until the history is compacted, and a key that holds a lease keeps it.
A file has at most 1,572,864 bytes, etcd's default `--max-request-bytes`; that bound counts the key and the request's own bytes too, so etcd refuses a file a little below it, or a smaller one where the server's bound is lower, in its own words.
etcd keeps no media type, so the file's own is dropped.
A write whose answer is lost is told as one that may have been stored.
The Keys panel walks the key space by prefix behind an opaque cursor, 500 keys a page by default and at most 1000.
Monitoring offers the overview, the tables and storage.
Maintenance offers three global operations, each behind a typed confirmation: Compact history, Defragment (the member this connection reaches only) and Disarm alarms.

## What it refuses

Before anything is sent, the parser refuses any command outside its table, any shell syntax, every global connection flag (`--endpoints`, `--user`, `--password`, `--cacert`, `--cert`, `--key`, `--insecure-*` and the like), a flag given twice, an abbreviated command and an integer in another base.
It names what it refuses and never quotes a value.
`compaction`, `defrag` and `alarm disarm` are refused in the editor and pointed to the maintenance cards.
Membership changes, `move-leader`, `snapshot save`, `downgrade`, `auth enable` and `auth disable`, user and role writes, `lock`, `elect`, `make-mirror`, `check`, `endpoint hashkv` and etcdctl's own information commands are not offered.
`del --prev-kv` over a range, a prefix or `--from-key` is refused, since etcd would return every deleted pair in one answer.

A write that reaches a Kubernetes storage prefix, or kube-apiserver's `compact_rev_key`, is refused before any write is sent.
The prefixes are `/registry/`, `/kubernetes.io/`, `/openshift.io/`, `/bootstrap/`, `/k3s/` and `/rke2/`, each with and without the leading `/` (`PROTECTED_PREFIXES` in `src/keys.ts`).
A single-key write onto a key that holds a Kubernetes protobuf or encrypted value is refused too, and so is one whose key cannot be read first.
A file put under a key is held to both rules.
A `lease revoke` first reads the keys its lease holds and is refused when one of them is protected or when etcd will not show them, because revoking a lease deletes its keys.
When the connection is read-only, every write command, value edit, file put under a key and maintenance operation is refused before any request, and the refusal says where the mode was set: the connection, its seed or the execution profile (`src/write-policy.ts`).

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads, with the agent credential given as a user and password pair.
The agent runs only a closed table of metadata reads (`src/agent-statement.ts`): `endpoint status`, `member list`, `alarm list`, `auth status`, `lease list`, `lease timetolive <lease id>` without `--keys`, `get "" --prefix --count-only`, and `get <key>` for one key, answered with its existence, revisions, version, lease and value size.
Every answer is projected to names, counts and sizes (`src/agent-metadata-read.ts`): no key name and no value is returned, and `inspect_schema` lists no key prefix.
A command longer than 4096 characters is refused.
When the profile opens, and again before every agent command, the server must show that authentication is on, that the user is neither `root` nor holds the `root` role, that every permission of every role it holds is READ, and that no READ range reaches a Kubernetes storage prefix or every key (`src/agent-read-only-proof.ts`).
A user whose roles cannot be read is refused.
No agent or MCP session is given a key's value as a file: the package refuses it before anything is sent.
A result past the row or byte budget is refused rather than cut.
The agent readings are storage and health.

## Measured against a live server

The live scripts are under `tests/live/`, run by hand and never by the package's test run:

- `tests/live/etcd-evidence.ts` captured every recorded answer under `tests/fixtures/etcd/`, under Bun and Node;
- `tests/live/etcd-agent-boundary.ts`, started by `tests/fixtures/etcd/v3.7.2/agent-boundary/run.sh`, captured the agent proof's answers in that directory;
- `tests/live/etcd-live.ts` and `tests/live/etcd-mcp-read.ts` check a built Studio serving this package over its HTTP routes and its MCP endpoint;
- `tests/live/etcd-files-live.ts` puts files under keys and reads them back through the served record and the real client.

Every server they ran against is `gcr.io/etcd-development/etcd:v3.7.2`, pinned by the digest `sha256:7c6c239825d00e3f6328a69caafd54be92063acf0c2ce78b8394699f52b75dc3`; the servers and their seed are described in `tests/fixtures/docker/README.md`.
The manifest's `compatibility` names etcd 3.7.2 tested on that image.

## Security

The gRPC client holds a closed allowlist of RPCs, never `Put` (`src/grpc-client.ts`), and every channel dials through the socket egress service Studio hands the open, so Studio's address rule applies to it; an open handed none is refused by name (`src/egress.ts`).
Studio's egress rule is described in https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md.
A Kubernetes protobuf or encrypted value, or any key under a Kubernetes secrets root (`/registry/secrets/`, `/kubernetes.io/secrets/`, `/bootstrap/`), is withheld on every surface, shown only as its kind and size (`src/values.ts`).
Saving such a value as a file is refused in the same words; for a key under a secrets root nothing is asked of etcd, so that refusal names no size.
The Kubernetes write protection is by prefix, and by content only where a single-key write meets a stored Kubernetes envelope: a custom `--etcd-prefix`, a range write outside the listed prefixes, a new key and a key holding Kubernetes JSON or CBOR are not recognised.
The read-only mode is enforced by the package on the connection that carries it; etcd with authentication off answers every request from anyone, writes included (`tests/fixtures/etcd/v3.7.2/agent-boundary/auth-off.json`), so the mode binds a person only where etcd authenticates the client with a secret that person does not hold.
etcd v3.7.2 lets a READ-only user grant and revoke leases (`reader-all.json` in the same directory), so the agent's closed table, which sends no lease grant, no lease revoke and no write, stays the boundary on top of the proof.
