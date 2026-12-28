# Sparkplug B

`@libredb/provider-sparkplug` connects LibreDB Studio, read-only, to an MQTT 5.0 broker carrying Sparkplug B 3.0.0 traffic: it subscribes for a bounded window and decodes what edge nodes and devices publish under the `spBv1.0` topic namespace.
Its wire is its own: an encoder of five packets (CONNECT, SUBSCRIBE, UNSUBSCRIBE, PINGREQ and DISCONNECT), `mqtt-packet`'s parser alone for what the broker sends, and a Sparkplug B payload decoder written from the specification.

Sparkplug B is a convention over MQTT for industrial plants: edge nodes and their devices publish birth certificates that name and type every metric, then data messages that carry the metrics' values under aliases.
**Sparkplug has no command that lists edge nodes or devices.**
A reader learns one exists only by subscribing and waiting for it to publish, and a birth certificate is published at QoS 0 and not retained, so an edge node that published nothing during a read looks exactly like one that is gone.
On a Sparkplug system a publish is an actuation, so the package never publishes: no host state, no command, no rebirth request, no Will and no retained message.

## Connection fields

- Host (`host`) and Port (`port`): the broker, port 1883 by default.
- Group (`database`): one Sparkplug group id, or empty for every group under `spBv1.0`.
  A group holding `+`, `#` or `/` is refused before any socket, since it would widen the subscription or make the filter invalid.

No connection string is accepted, and the connection carries no user name or password: the package connects anonymously.
A field of the wrong type is refused by name, never coerced.
Each session's client id is `libredb-` and 16 random hex digits, so a session never takes over an edge node's session.
Every CONNECT declares MQTT version 5, writes Clean Start with a Session Expiry Interval of zero and no Will, and declares a keep alive of 60 seconds.
A broker that speaks MQTT 3.1.1 alone refuses the handshake.

`disable` is plain TCP and every other SSL mode is TLS.
`require` encrypts and checks no certificate; every `verify-` mode checks it, and the connection's own `rejectUnauthorized` overrides the mode's default either way.
A client certificate without its key, or a key without its certificate, is refused before any socket.
A broker addressed by an IP literal is sent no server name and verified against its IP SAN.
A dial that fails on a certificate is told apart from an address that answered nothing, so the refusal points to the SSL / TLS panel rather than to the address.

An SSH tunnel is offered: the package dials the tunnel's local end and checks the broker's certificate against the far end's host.

## What it supports

The manifest lists Sparkplug B 3.0.0, tested on Eclipse Mosquitto and EMQX at pinned image digests.

- The tree: Group, then Edge node, as container levels, and under an edge node the `node` object (the edge node's own metrics) and one `device` object per device.
  An object's columns are the metrics its birth certificate declared, typed by their datatype's name.
  A status is set only where a reader has something to do: "death seen in this read" or "not seen in this read", never the word online.
- An object's Source tab: the decoded birth certificate as JSON, marked `stored` where an aware broker had stored it, with a liveness part.
- The console: one JSON request with the optional keys `group`, `edgeNode`, `device`, `seconds`, `limit` and `includeBirths`; each read is a fresh session listening for the window asked for, answering one row per metric value.
- The overview panel: the payload convention, `Sparkplug B, specification 3.0.0`, and the edge nodes, devices and certificates the last read saw.
  Health counts the edge nodes and devices the last read saw.
- Test Connection answers the manifest's `quiet-plant` caution when the broker accepted the connection and sent nothing for the window.
- A tree click and Generate Query write the read request of the clicked group, edge node and device.

The open is one read: the session subscribes once, collects what the broker delivers until one of the read's budgets ends it, and the tree, the sources, the overview and health are drawn from it.

**Accepted limitation: Sparkplug has no command that lists edge nodes or devices, so no read is ever complete.**
An edge node or device that published nothing during the window may still exist, and a broker that stores no certificates hands a reader none from before it subscribed.

**Accepted limitation: a console read ends at the window it names, not at the call's deadline.**
The package cannot cancel a read, so a window longer than the time Studio gives the call is answered by Studio's own timeout, and the read's session runs on until its window ends.

## What it refuses

- Every write: the encoder has no function that writes a PUBLISH and CONNECT takes no Will parameter, so the manifest states every write path `absent`, with `PACKET` in `src/encoder.ts` as the editor's proof.
- In a console request: a key outside the six, a window outside 1 to 300 seconds, a limit outside 1 to 10,000, a device without its edge node, and a rebirth, host id, command or publish, each refused by name before anything is read.
- An open that cannot read: a dial that never opened, a broker that refused the connection or every subscription, a broker that takes no wildcard subscription, and a socket that answered no CONNACK each refuse the open with a sentence naming the address, so a wrong address is never shown as a quiet plant.
- A call that carries no egress service dials nothing.
- No key scan, cancel, end of scope, transaction or maintenance is offered.

## Measurements

Every number below is a constant the code uses, read back by `tests/unit/operator-docs.test.ts`, so a row that disagrees with the code fails.

| Constant | Value | What it bounds |
|---|---|---|
| `SPARKPLUG_DEFAULT_PORT` | `1883` | The default port, the manifest's `connection.defaults.port` |
| `DEFAULT_WINDOW_SECONDS` | `3` | Seconds one read listens where no console request names a window, the open's and every agent read's |
| `MAX_WINDOW_SECONDS` | `300` | The longest window a console request may name |
| `MAX_ROWS` | `10000` | The most rows a console read answers |
| `MAX_MESSAGES_PER_READ` | `50000` | Messages one read takes before it ends on its own budget |
| `MAX_BYTES_PER_READ` | `33554432` | Bytes (32 MiB) of payloads one read keeps; past twice that of raw bytes the read ends |
| `KEEP_ALIVE_SECONDS` | `60` | The keep alive the CONNECT declares; a PINGREQ goes out at half of it |
| `SPARKPLUG_AGENT_MAX_ID_CHARACTERS` | `256` | The longest group, edge node or device id an agent read may name |
| `SPARKPLUG_AGENT_MIN_STATEMENT_MS` | `4000` | The least time an agent read is admitted with: the window and the least dial |

## Agent mode and MCP

A session opened under a read-only policy is an agent-mode session.
Its open is a handshake that subscribes to nothing: CONNECT and DISCONNECT.
It offers no Source and no monitoring panel, its tree answers no container and no object, since every level of the tree is an id, and its agent walk scope is `none`.

On a session opened to be sent statements, every statement is a read-only execute of one JSON object (`sparkplugread`):

| Request | What it sends | What it answers |
| --- | --- | --- |
| `{"read": "window"}` | one SUBSCRIBE to `spBv1.0/#`, or to the connection's own group, for one window | one row of totals: groups, edge nodes and devices seen, messages by type, metrics, payload bytes |
| `{"read": "group", "group": "G"}` | one SUBSCRIBE to that group | one row for it: whether it was seen, its messages by type, whether a birth or death was seen, its last arrival |
| `{"read": "edgeNode", "group": "G", "edgeNode": "E"}` | its own birth, death and data topics, in full | the same row for the edge node |
| `{"read": "device", "group": "G", "edgeNode": "E", "device": "D"}` | its own birth, death and data topics, in full | the same row for the device |

Every row opens with the window's own columns, `window_ms`, `listened_ms`, `stop_reason`, `scope`, `broker_reason_code` and `subscriptions_refused`, as the manifest's `safeguards.metadataOnly` states them.
Group, edge node, device and host application ids, metric names, values, properties and stored certificates are withheld: no answer names an id, and an exact read does not echo the id it named.
Refused before anything is sent: a key other than `read`, `group`, `edgeNode` and `device`, an id with `+`, `#` or `/`, a group named `STATE`, an id longer than 256 characters, a read of another group on a connection that names one, a command, a rebirth, a host id, a publish and a Will.
An estimating plan is refused, and so is a call whose time left cannot hold a whole window and the least dial.
A result past the byte budget is refused, never truncated.
A failure is worded by its kind, never by the broker's or the transport's words, which can name an address.

MCP clients run the same read with `run_sparkplug_read`, and `inspect_schema` lists no group, edge node or device.

**Accepted limitation: the id scope is the broker's ACL and the connection's group.**
A group outside the anonymous ACL and a group that does not exist answer alike, since the broker grants the subscription and delivers nothing for both.

## Measured against a live server

Both checks run against the broker and publisher of `tests/fixtures/docker/compose-service.yml`: `eclipse-mosquitto:2.0.22`, pinned by digest, with a Python publisher standing in for an edge node.

- `tests/live/sparkplug-live.ts` drives a built Studio over HTTP.
  It checks that console reads carry the plant: the node's values, the device apart from its node, a birth-only node's values, a node with no certificate reported as unnameable, a stored certificate marked as possibly stale, and an empty Group against a named one.
  It also checks the tree's groups and edge nodes, that four refused requests are refused by name, that the broker's digest is the pinned one, that a port with nothing on it is a connection failure, not an empty read, and that Test Connection on a group nobody publishes under answers the quiet-plant caution.
- `tests/live/sparkplug-mcp-read.ts` drives Studio's MCP endpoint, held to the capture under `tests/fixtures/sparkplug/mosquitto-2.0.22/mcp-boundary/`.
  It checks that the window, group, edge node and device reads answer exactly the manifest's metadata-only columns with the completeness sentence; that a group nobody publishes under answers `seen` false; that every request outside the closed table is refused; that `inspect_schema` answers an empty page; and that no answer names a fixture id or metric name.

The captures under `tests/fixtures/sparkplug/mosquitto-2.0.22/agent-boundary/` and `tests/fixtures/sparkplug/emqx-5.8.9/agent-boundary/` record what a stock Mosquitto 2.0.22 and EMQX 5.8.9 did with the agent's reads; the unit tests replay them.

## Security notes

- The package connects anonymously, so the broker's anonymous ACL is the only layer the broker adds.
- Every subscription asks for QoS 0, and no filter the package writes on an agent read reaches a host application's `STATE` or a shared subscription.
- Every read is a fresh socket dialled through the call's egress service, which the package asks for the lookup of the host exactly as it dials it, with no address check of its own; a refusal the service raises reaches Studio unchanged.
  Studio's service refuses link-local addresses and AWS's IPv6 instance metadata address whether or not its private-address guard is on.
- Through an SSH tunnel the egress rule is checked against the local forward the socket dials; Studio refuses a broker at the far end written as a link-local address, AWS's IPv6 instance metadata address or an IPv6 address with a zone before it opens the tunnel, and a far end given as a name is resolved by the SSH server and not checked.
- The first agent or MCP call on a connection opens two broker sessions, the handshake and the read, each with a client id of its own; a later call opens the read alone.
