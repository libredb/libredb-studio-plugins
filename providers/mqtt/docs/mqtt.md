# MQTT

`@libredb/provider-mqtt` serves the `mqtt` engine, displayed as MQTT, over MQTT 5.0 alone: read-only browsing of a broker's topic tree in the Keys panel, a topic's last message in its Source tab, and the agent's metadata-only reads of a window or one topic.
The manifest, `libredb-provider.json`, is the source of every declared fact below.

MQTT is a publish and subscribe protocol: a client subscribes to a topic filter and the broker delivers the messages published on the topics it matches, and a retained message on a topic is delivered to each new subscription.
**MQTT has no command that lists topics.**
A client learns a topic exists only by subscribing to a filter and waiting for a message on it, so a topic nobody published to during a read is indistinguishable from a topic that does not exist.
The package never publishes, never registers a Will and never keeps a session on the broker.

## Connection

The fields are the manifest's `connection.fields`: `host`, `port`, `user`, `password`, `database` and `allowInsecureAuth`, with port 1883 by default.
The `database` field, labelled "Topic filter", carries the discovery filter, trimmed where it is read; empty means `#`, which matches no topic under a `$` root by the MQTT specification.
NanoMQ 0.25.7 delivers such a topic for `#` all the same; a filter such as `plant/#` leaves it out.
No connection string is read.
A field of the wrong type is refused by name, never coerced, and a broker address, user name or password longer than an MQTT string can carry (65,535 bytes) is refused before any socket.

The CONNECT declares version 5, so a broker that does not speak 5.0 refuses the handshake: a 5.0 broker refusing the version answers 0x84, a 3.1.1 broker answers the older CONNACK's return code 1, and the package names both.
Each session's client id is `libredb-` and 16 random hex digits, so a session never takes over a live client's id.
Every CONNECT writes Clean Start with a Session Expiry Interval of zero and no Will, so nothing is left behind for the broker to queue.

### TLS

The TLS modes are the manifest's `connection.tls.modes`: `disable` is plain TCP and every other mode is TLS.
`require` encrypts and checks no certificate; every `verify-` mode checks it, and the connection's own `rejectUnauthorized` overrides the mode's default either way.
The CA certificate, client certificate and private key reach the TLS dial as `ca`, `cert` and `key`, and an empty one is not sent.
A broker addressed by an IP literal is sent no server name and verified against its IP SAN; a host name is sent as typed.

### Credentials in the clear

A password over no TLS to a host that is not this machine (loopback) is refused before any socket, unless an SSH tunnel carries the connection or the reader ticked "Send the password without TLS", the `allowInsecureAuth` field.
The refusal never repeats the host, and names the box that allows it.

### SSH tunnel

The manifest offers the SSH tunnel (`connection.sshTunnel.offered`).
Studio opens the tunnel, hands the package its local end as `host` and `port`, and hands the far end as `tunnelFarEnd`.
The package dials the local end and checks the broker's certificate against the far end's host, since the certificate belongs to the broker and not to the forward.

## Read-only by construction

The manifest's `policy.writeReach` is `none`, every write path in `safeguards.writePaths` is `absent`, and the editor's proof is `guardOutboundPacket` in `src/valve.ts`.
The wire is the package's own: an encoder of five packets (CONNECT, SUBSCRIBE, UNSUBSCRIBE, PINGREQ and DISCONNECT), a valve that checks every outbound byte again before it reaches the socket, and `mqtt-packet`'s parser alone for what the broker sends.
The encoder has no function that writes a PUBLISH, CONNECT takes no Will parameter, and the valve refuses any other outbound packet type on the bytes.
The session imports `mqtt-packet`, and the build resolves that specifier to the driver's `parser.js` and throws when the bundle would carry `mqtt-packet`'s root or either of its writer modules.
A subscription asks for QoS 0 at most, and a filter beginning with `$share/`, `$queue/` or `$exclusive/` is refused before SUBSCRIBE, since a shared or exclusive subscription takes messages away from the devices subscribed beside Studio.

## Measurements

Every number below is a constant the code uses, read back by `tests/unit/operator-docs.test.ts`, so a row that disagrees with the code fails.

| Constant | Value | What it bounds |
|---|---|---|
| `MQTT_DEFAULT_PORT` | `1883` | The default port, the manifest's `connection.defaults.port` |
| `MQTT_READ_BUDGET_MS` | `3000` | Milliseconds one read listens, from when the connection was ready |
| `MQTT_READ_BUDGET_MESSAGES` | `50000` | Messages one read takes before it ends on its own budget |
| `MQTT_READ_BUDGET_BYTES` | `33554432` | Bytes (32 MiB) one read takes before it ends on its own budget |
| `MQTT_CONNECT_TIMEOUT_MS` | `10000` | Milliseconds the dial and the handshake are given |
| `MQTT_MAX_INBOUND_BYTES` | `8388608` | Bytes (8 MiB) of the largest packet taken off the wire; a larger one is skipped by byte count and reported as a loss |
| `MQTT_MAX_STRING_BYTES` | `65535` | Bytes of an MQTT string: the broker address, the user name, the password and a topic |
| `MQTT_KEY_SCAN_DEFAULT_COUNT` | `1000` | Topics a Keys panel page holds where the reader names no count, the key scan's `defaultCount` |
| `MQTT_KEY_SCAN_MAX_COUNT` | `10000` | The most topics a page may ask for, the key scan's `maxCount` |
| `MQTT_AGENT_MIN_STATEMENT_MS` | `4000` | The least time an agent read is admitted with: the window and the shortest dial |

## The calls

The manifest's `calls` offer:

- `objects.keyScan`, the Keys panel's walk, under the object model's `keyScan` shape: a decimal cursor, a prefix pattern on `/`, and no total.
- `objects.source`, a topic's last message.
- `monitoring.panel`, for the overview panel, the one the manifest's `facets.monitoring` offers.
- `console.execute`, which honours `readOnly` and serves the read-only statement session alone, for the agent's reads.
- `health`.

No object tree is offered: the object model's one kind, `topic`, is enumerated by the key browser, since a broker publishes no listing and no count.
No cancel, transaction, maintenance or pool statistics are offered.
A statement sent to an editor session is refused with the sentence that MQTT has no query language and no command that lists topics.
The manifest's `editor.dialect.generators` is null, so no code is generated for a topic.

### The Keys panel

The open is one read: the session subscribes once to the connection's filter, collects what the broker delivers until one of the read's budgets ends it, and keeps it.
That read is both the connection test and the tree the Keys panel draws.
A first page asked for again with the pattern served last is a refresh: it reads the broker again and replaces the tree.
A first page with a different pattern narrows the read held and opens no connection.

Every page answers the cursor `"0"`, the end of the walk, and a total of 0.
A topic left off the page by its count is counted in `skipped`, with the remedy of a narrower filter.
Every page carries its read's outcome: `incomplete` where the package can prove the read short, `unknown` otherwise, why it stopped, and each loss it can prove; never `complete`.
A row's type cell is the server's Message Expiry Interval where the message carried one, and `retained` otherwise; age is never shown, since the wire does not carry it.

**Accepted limitation: the Keys panel cannot ask for a second page.**
MQTT has no cursor to resume from, and two reads merged would draw a tree that never existed on the broker at any instant, so a topic past the page's count is reported as skipped rather than served later.

**Accepted limitation: MQTT has no command that lists topics, so no read is ever complete.**
A topic nobody published to during the read and the broker holds no retained message on is not seen, and the package never infers completeness from timing.

### Sources

A topic's source is a second read, subscribed to that one topic in full, the only read that keeps a payload.
Its payload part is the last message's payload as JSON or text, and its metadata part the message's facts; a topic the read did not see answers the reason there is none, never an empty payload.
An empty topic name is refused before any dial.

The overview names `MQTT 5.0` and the number of topics the last read saw, with "unknown" for the uptime; health answers the topics the last read saw and "unknown" for the cache ratio.

## Errors

A configuration the package refuses before any socket answers the `config` kind.
A refused handshake answers the `query` kind with the package's own sentence for the CONNACK reason code, which names no broker text and no credential.
A broker that could not be reached, a handshake that never finished and an answer that is not MQTT 5.0 answer the `query` kind with a sentence naming the cause.
A refusal of the egress service is Studio's own and reaches Studio unchanged.

## Agent mode and MCP

The manifest's `mcp` makes the engine exposable with a statement read; the MCP tool is `run_mqtt_read`, in the `mqttread` language, and `inspect_schema` refuses an MQTT connection.
A session opened under a read-only policy opens with a handshake that subscribes to nothing, CONNECT and DISCONNECT, and offers no `objects.source`, no `objects.keyScan` and no `monitoring.panel`.
Each statement is one JSON object:

| Request | What it sends | What it answers |
| --- | --- | --- |
| `{"read": "window"}` | one SUBSCRIBE to `#`, for one window | one row of totals: `topics_seen`, `messages`, `retained_messages`, `payload_bytes`, `messages_lost` |
| `{"read": "topic", "topic": "plant/line1/temp"}` | one SUBSCRIBE to that topic, for one window | one row for that topic: `seen`, `messages`, `retained`, `delivered_qos`, `payload_bytes`, `last_seen_ms` |

Both rows open with the window's own columns, `window_ms`, `listened_ms`, `stop_reason`, `scope` and `broker_reason_code`, as the manifest's `safeguards.metadataOnly` states them.
Each read is a fresh session over the same encoder and valve, and its answer says that a topic not seen in the window may still exist.
Topic names, payloads, user properties, correlation data, response topics and content types are withheld: no answer names a topic.
Refused before anything is sent: a publish, a Will, a key other than `read` and `topic`, a topic with `+` or `#`, a topic under a `$` root, a topic that is not one MQTT string, an estimating plan, and a call whose time left cannot hold a whole window and the shortest dial.
A result past the byte budget is refused, never truncated, and a failure is worded by its kind, never by the broker's or the transport's words.
No agent credential is required (`mcp.agentCredentialRequired` is false), and no broker tells a client what its ACL grants, so give a seed exposed to MCP a login whose ACL grants read alone on the topics an MCP client should count.

**Accepted limitation: the topic scope is the broker's ACL.**
A topic outside the login's ACL and a topic that does not exist answer alike, since the broker grants the subscription and delivers nothing for both.

## Measured against a live server

The manifest's `compatibility` lists Eclipse Mosquitto 2.1.2, tested on `eclipse-mosquitto` at `sha256:860aeb5d63ce509508f6dcfb2bc8a1c1dd2bc60555b562b45ce90e52d8dabb0f`, EMQX 5.8.9, tested on `emqx/emqx` at `sha256:35b46f7aa7a0d51f3959e4344221ac5ec7f948b03e43099286b6c40a07bb393b`, with a note that a stock EMQX refuses the default filter `#` with SUBACK 135, HiveMQ CE 2026.6, tested on `hivemq/hivemq-ce` at `sha256:a9b6cc65d486a8ec9db972099145cf87936b44c2a24821b068d13b6d6128ebb1`, and NanoMQ 0.25.7, tested on `emqx/nanomq` at `sha256:ed5a9bb892f58e59aa4e47a9932fb7e056f5ae57ba201414c793b8c961587784`.

Two live checks drive a built Studio serving this package against a hand-started Mosquitto 2.1.2, and the test runner never collects them:

- `tests/live/mqtt-read-only.ts` (`bun run live:read-only`) runs Test Connection, the plaintext password refusal, the Keys panel, a Source tab, the overview and health over Studio's routes, and fails if the broker's retained set differs after the run.
- `tests/live/mqtt-mcp-read.ts` (`bun run live:mcp-read`) checks that `run_mqtt_read` answers exactly the metadata-only columns, names no seeded topic or payload, refuses what its closed table leaves out, that `inspect_schema` refuses the connection, and that the retained set is unchanged.

Recorded captures replayed by the tests:

- `tests/fixtures/mqtt/captures/` holds the bytes Mosquitto 2.1.2, HiveMQ CE and NanoMQ sent, replayed by `tests/integration/mqtt-provider.test.ts`, which also fails if any outbound packet is not one of the five permitted types.
- `tests/fixtures/mqtt/mosquitto-2.1.2/agent-boundary/boundary.json` (read by `tests/unit/agent-boundary.test.ts`) and `tests/fixtures/mqtt/mosquitto-2.1.2/mcp-boundary/boundary.json` (read by `tests/unit/mcp-boundary-capture.test.ts`) were recorded on the two digest-pinned brokers above, which each directory's `run.sh` starts: behind Mosquitto's ACL a narrow login counts its own topics alone, every refused form sends nothing past the handshake, the reads change no retained message, and a stock EMQX refuses the window's `#` with 135.

## Security

Every read is a fresh socket, dialled through the egress service Studio hands on every call (`ctx.socketEgress.lookup`); the address rule is Studio's, and the package writes no address check of its own.
A refusal of that service, for a literal address before any socket or for a resolved address through the lookup, reaches Studio unchanged, and a call that carries no egress service dials nothing.
Through an SSH tunnel the rule is checked against the local forward the socket dials, and the far end is resolved by the SSH server.
`tests/live/mqtt-read-only.ts --blocked` checks that Studio, started with `DB_HTTP_BLOCK_PRIVATE_HOSTS=true`, refuses a broker on a private address.
