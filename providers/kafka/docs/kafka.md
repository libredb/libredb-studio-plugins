# Apache Kafka provider package

`@libredb/provider-kafka` serves the `kafka` engine, displayed as Apache Kafka: read-only browsing of topics, consumer groups and brokers, and reading a topic's messages through a JSON read request.
The manifest, `libredb-provider.json`, is the source of every declared fact below.

The client library is `@platformatic/kafka`, used fetch-only: the package never produces, commits an offset, joins a group or creates a topic.
A read sends Fetch v13 itself, so a broker whose Fetch range does not hold version 13 is refused at the first read with a sentence naming its range, such as "This broker answers Fetch versions 0 to 12; a read sends Fetch 13, which Apache Kafka answers from 3.1 on".

## Connection

The fields are the manifest's `connection.fields`: `host`, `port`, `saslMechanism`, `user` and `password`, with port 9092 by default.
`saslMechanism` is declared by the package (`connection.declaredFields`) with the `identity` class and is part of the provider cache key; the dialog offers None, `PLAIN`, `SCRAM-SHA-256` and `SCRAM-SHA-512`.
One bootstrap address is enough: the client learns every broker from the metadata the cluster answers.
A host written in brackets, the URL form of an IPv6 literal, is passed to the client without them.
No connection string is read.

The package refuses, before any client is built and never echoing a value:

- a `user` or `password` with no `saslMechanism`;
- a mechanism other than the three above;
- any mechanism with TLS off, since PLAIN sends the password in the clear;
- a `user` or `password` holding a line break or a NUL, which SASL cannot carry, or one that is not a string.

OAUTHBEARER, GSSAPI and AWS MSK IAM are not offered.

### TLS

The TLS modes are the manifest's `connection.tls.modes`: `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` is plaintext; `require` encrypts without verifying the certificate unless `rejectUnauthorized` is set; the verifying modes check the certificate against the supplied CA or the runtime's trust store.
The CA, client certificate and client key reach the client as `ca`, `cert` and `key`, and `rejectUnauthorized` defaults to true in every mode but `require`.
A panel with no mode reads as a verifying one, and a mode the list does not name, or a member of the wrong type, is refused naming the field.
A handshake or verification failure is a connection failure, and no connection is retried without TLS.

### Where Studio connects next

A Kafka client connects to the addresses the broker advertises in its metadata, and authenticates to each with the connection's SASL credentials.
An advertised address that cannot be reached after the bootstrap succeeded is a connection failure naming that host and port, and saying the cluster's advertised listeners must be reachable from where Studio runs.

**Accepted limitation: the broker chooses where Studio connects next.**
A Kafka broker's metadata chooses the further hosts Studio connects to, with the connection's SASL credentials, so a hostile or misconfigured broker can direct Studio, with them, to any host and port.
Restricting advertised hosts to the bootstrap host's domain would break legitimate clusters, since managed services advertise per-broker names, so this is stated, not mitigated.
Use TLS with verify-full so credentials reach only hosts whose certificate the configured CA vouches for.

**Accepted limitation: no SSH tunnel.**
A Kafka connection refuses an SSH tunnel, for the same reason: a tunnel forwards one address, and the client reaches every broker at the address that broker advertises.
The refusal is the manifest's `connection.sshTunnel.refusal`.

## What it supports

The manifest's `calls` offer `console.execute` (honouring `readOnly`), `objects.tree`, `objects.source`, `monitoring.panel` for the overview and storage panels, and `health`.
No cancel, transaction, maintenance or pool statistics are offered.

The object kinds are the manifest's `objects`: `topic`, `consumer_group` and `broker`, each with a JSON source and no container, since one connection is one cluster.

- A topic lists as `offline` if a partition has no leader, else `under-replicated` if a partition's in-sync replicas are fewer than its replicas; its source shows its partitions with leaders, replicas and offsets, and the configs that differ from the default.
- A consumer group's source shows its members, committed offsets and lag per partition (high watermark minus committed offset); a partition with no committed offset shows lag as `null`, never 0.
  Both classic and KIP-848 `consumer` groups are listed.
- A broker's source shows every config, an entry the broker marks sensitive shown as "redacted by the broker".
- The internal topics `__consumer_offsets`, `__transaction_state` and `__share_group_state` are neither listed nor readable.
- One topic listing holds at most `KAFKA_TOPIC_LIST_CAP` names, and a listing past the cap says so.

Listings are filtered by the principal's Describe ACL, so a principal with no ACL sees an empty cluster with no error.

### The read request

The editor text is one JSON object; an unknown key, a wrong type or a missing `topic` is refused naming the key, before any request.

```json
{ "topic": "orders", "partition": 0, "from": "earliest", "limit": 50 }
```

- `topic` is required; `partition` is optional (absent means every partition).
- `from` is `"earliest"`, `"latest"` (the default: the last `limit` messages), `{"offset": n}` (requires `partition`; an offset past 2^53 must be a digit string) or `{"timestamp": "<ISO-8601 with a zone>"}`.
- `limit` is 1 to 500, default 50, counted across partitions.

A row has the fields `partition`, `offset` (a decimal string), `timestamp`, `key`, `key_encoding`, `value`, `value_encoding` and `headers`.
Reads are read-committed: transaction markers and aborted records are never rows.
Each key, value and header value is shown as `null`, as a Confluent-framed `schema id <N>, not decoded`, as parsed JSON, as text, or as base64 of its first bytes, in that order of rules; no Schema Registry is read.

## Measurements

| Constant | Value | What it bounds |
|---|---|---|
| `KAFKA_READ_ROW_LIMIT` | `500` | The largest `limit` a read request takes, counted across its partitions; the default is 50 |
| `KAFKA_RESULT_BYTE_BUDGET` | `8388608` | Bytes (8 MiB) of record data the rows of a result hold, after decompression |
| `KAFKA_CELL_LIMIT` | `65536` | Characters (64 Ki) of rendered text in one cell |
| `KAFKA_TOPIC_LIST_CAP` | `2000` | Topic names one listing holds |
| `KAFKA_DEFAULT_PORT` | `9092` | The default bootstrap port, the manifest's `connection.defaults.port` |

A bound that cuts a read sets `boundApplied`, and the budget and the cell limit also carry a warning naming what was cut.
The first record is always kept, so a read never answers nothing because one record is larger than the budget.

**Accepted limitation: decompression before any bound.**
The Kafka client decompresses every batch of a fetch response whole, synchronously and with no output cap, before any bound of the package applies, and the broker bounds only the compressed batch.
So one answer can hold its compressed size times the codec's ratio in the Studio process, measured at about 1,029 to 1 for gzip and 32,692 to 1 for zstd, and a hostile broker is bounded by neither, because the client buffers whatever frame length the broker announces.

## What it refuses

The manifest's `policy.writeReach` is `none`, and every write path in `safeguards.writePaths` is `absent`.
The client sends only the APIs `KAFKA_READ_APIS` lists in `src/platformatic-client.ts`: Fetch, ListOffsets, Metadata, OffsetFetch, FindCoordinator, DescribeGroups, ListGroups, DescribeConfigs, DescribeLogDirs, ConsumerGroupDescribe and the version and SASL handshakes.
`tests/unit/write-reach.test.ts` holds that set against the real library, and `tests/unit/seam-guard.test.ts` fails if the library is loaded anywhere but `src/platformatic-client.ts` or a library member outside its allowlist is called.
Every Metadata request passes `autocreateTopics: false`, so reading a missing topic never creates it.
The Consumer is built with the group id `libredb-studio-never-joined` and never joins it.
No kind accepts a row write or a source edit, no EXPLAIN is offered, and the manifest's `migrationDdl` refuses table DDL: "A topic holds messages, not rows with declared columns, so there is no column definition to change."

## Agent mode and MCP

The manifest's `mcp` makes the engine exposable with a statement read, and the MCP statement tool is `run_kafka_read`, in the `kafkaread` language.
A session opened under a read-only policy offers no `objects.source` and no `monitoring.panel`, and every read it makes goes through a client that holds the Metadata and ListOffsets reads alone.
The agent's read request is one JSON object of the keys `read`, `topic`, `after` and `limit`, where `read` is `"topics"`, `"brokers"`, `"partitions"` or `"offsets"`, and `limit` is 1 to 500, default 50.
Its answer is the metadata-only projection of the manifest's `safeguards.metadataOnly`: never a record's key, value, headers or timestamp, a broker's host and port, a config, a log directory or a consumer group.
A platform's own topics, whose name starts with `_` or `connect-`, and the internal topics are withheld from every listing and refused when named.
Any other key or read, a key written twice, a limit past 500 and the editor's record read are refused before anything is sent.
No agent credential is required (`mcp.agentCredentialRequired` is false), so what MCP lists is every topic the login may Describe.

## Measured against a live server

The manifest's `compatibility` lists Apache Kafka 4.3.1, tested on `apache/kafka` at `sha256:77e3df9054047a88b520d0cc46e16696d3b22022e1d580aeccd2632df6532837`, and Redpanda 26.2.2, tested on `redpandadata/redpanda` at `sha256:468bd13a9f2bd24794cb7fddc867c767fb1008b9a07b297b89fde48c564d7d96`.
The Redpanda entry carries four notes the connection dialog shows, and the Apache Kafka entry has none.

Two live checks drive a built Studio serving this package against a hand-started broker, and the test runner never collects them:

- `tests/live/kafka-read-only.ts` (`bun run live:read-only`) runs every editor surface over Studio's routes, snapshots the broker with its own tools before and after, fails on any difference, and searches the broker's log for an automatic topic creation and for the never-joined group; its `--tripwire` seed runs in `apache/kafka:4.3.1`.
- `tests/live/kafka-mcp-read.ts` (`bun run live:mcp-read`) checks that `run_kafka_read` answers exactly the metadata-only columns, withholds the platform and internal topics, refuses what the closed table leaves out, answers the least `timeout_ms` as a timeout while the broker is paused, and leaves the broker snapshot unchanged.

Recorded captures replayed by the unit tests:

- `tests/fixtures/kafka/*.json`, answers of `@platformatic/kafka` 2.11.0 against `apache/kafka:4.3.1` and `redpandadata/redpanda:v26.2.2` at the digests above, with their provenance in `tests/fixtures/kafka/README.md`.
- `tests/fixtures/kafka/4.3.1/write-reach/write-reach.json`, replayed by `tests/unit/write-reach.test.ts`: the topic list, every end offset and every group's committed offsets unchanged across every provider surface on a broker with automatic topic creation on.
- `tests/fixtures/kafka/4.3.1/agent-boundary/boundary.json`, read by `tests/unit/agent-boundary.test.ts`, and `tests/fixtures/kafka/4.3.1/mcp-boundary/boundary.json`, both on Apache Kafka 4.3.1 at the digest above; each directory's `run.sh` starts the broker shape the capture was taken on.

## Security

The package reads no egress decision: a broker's address, and every address the brokers advertise, is reached as the cluster names it.
The broker chooses the further hosts and the client takes no SSH tunnel, as the accepted limitations under Connection state.
The client's protocol logger prints the first bytes of every request frame when `DEBUG` names it, and a SASL PLAIN frame carries the password, so the package mutes that logger when it loads the client.

**Accepted limitation: the broker chooses how much work a SCRAM exchange takes.**
The Kafka client's SCRAM exchange runs PBKDF2 over the password as many times as the broker's first SCRAM answer asks, checking only the lower bound, while Apache Kafka 4.3.1 stores no credential above 16,384 iterations.
A larger count comes only from a hostile broker or from one in the middle of a connection whose certificate is not verified, as TLS mode `require` leaves it, and each exchange holds a thread of the runtime's pool for as long as its count takes.
The client offers no hook that runs before that work, so the exposure is stated rather than bounded; TLS `verify-full` keeps it to brokers whose certificate the configured CA vouches for.

**Accepted limitation: the broker chooses how often a connection authenticates again.**
A broker that answers a SASL authentication with a session lifetime (KIP-368) has the Kafka client authenticate again at 80% of it, for as long as the connection is open and with no floor on the lifetime.
The client applies the lifetime inside its connection, where the package never sees it, so a hostile or misconfigured broker can keep the Studio process busy per connection while the session is open; closing the session stops it.
