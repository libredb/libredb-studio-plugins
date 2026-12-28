# ChirpStack

`@libredb/provider-chirpstack` connects LibreDB Studio, read-only, to a ChirpStack v4 LoRaWAN Network Server over its gRPC API.
It shows the tenants, applications, devices and gateways of the network, and reads their metrics, a device's downlink queue and the newest events and frames ChirpStack retains.

It was measured against ChirpStack 4.20.2, the one version the manifest lists.
ChirpStack v3 has another API and is not supported, and neither is ChirpStack's REST proxy, a separate service in front of the same gRPC API.

## Connection fields

- Host (`host`) and Port (`port`): ChirpStack's API, the same port as its web interface, 8080 by default.
- API key (`password`): a key made under API keys in ChirpStack.
- Tenant ID (`database`): the tenant's UUID, which its page's address in the web interface holds.
  A tenant's key opens only with its own tenant's id, and the server's answer to a wrong one does not say which of the two is wrong.
  Leave it empty only with an admin key, to browse every tenant.
  With an admin key it narrows the tree and the reads that take a `tenant`; `tenants` still lists every tenant, and a request that names an application, a device or a gateway reaches whatever the key does.
- Send the password without TLS (`allowInsecureAuth`): the consent described under TLS below.

A connection with a user is refused, since ChirpStack's API has no user name.
A field of the wrong type is refused by name, before anything is sent.

### The key to use

Use a read-only API key of one tenant.
ChirpStack does not tell a client whether a key is read-only, so the package cannot check that this one is.
**A read-only key still reads device keys.**
ChirpStack 4.20.2 answers a device's root keys and session keys, a multicast group's keys and an integration's credentials to a read-only key.
This package calls none of those methods, but any other client that holds the key can, so treat the key as a secret.

Test Connection names a key that reaches further than one tenant needs, and still opens:

- `admin-key`: the key reaches every tenant of the server.
- `session-token`: the key is the token of a user's login, which expires and carries all the rights of that user.

### TLS

ChirpStack's API port speaks no TLS, so every SSL mode needs a TLS proxy in front of it that passes gRPC, such as nginx with `grpc_pass`.
`disable` is plaintext and every other mode is TLS.
`require` encrypts and checks no certificate; `verify-system`, `verify-ca` and `verify-full` check it, and the connection's own `rejectUnauthorized` overrides the mode's default either way.
A failed TLS connection is never tried again in plaintext.

Without TLS the key travels in the clear, so the package sends it only to this machine, through Studio's SSH tunnel, or where the connection ticks "Send the password without TLS".
Any other plaintext connection is refused before a socket opens.
Under an SSH tunnel the certificate is checked against the far end's host.

## What it supports

- The tree: Tenant, then Application, as container levels.
  A tenant holds its gateways and device profiles, an application its devices and multicast groups.
  A profile the whole server shares is listed under every tenant with "(shared)" after its name.
  A device ChirpStack never saw is marked "never seen", and a gateway "offline" or "never seen"; one in order has no mark.
  When a device was last seen is in its Source tab and in the `devices` read.
- An object's Source tab: ChirpStack's answer as JSON.
  A device profile shows its codec script as stored, and its settings beside it.
  A multicast group shows its list entry, since the call that reads one group answers its keys.
  Where fields or a device's variable values were left out, a part of its own says so, and the printed part is marked partial.
- The editor: one JSON read request, described below.
- The overview panel: with a Tenant ID, active, inactive and never seen devices and online, offline and never seen gateways; without one, the number of tenants.
  ChirpStack's version is not shown, because it answers its version to no API key.
- A click on an object opens its Source tab.
  A device's menu also offers Read events and Read frames, and a gateway's Read frames: each writes the read request into a new tab and runs it, for the default window.
  The other reads are written by hand in the editor.

Paths hold identifiers and not names, since ChirpStack allows two tenants or two devices of one name.

## Read requests

A request is one JSON object.
`read` names the read, and the other members are the ones listed here; an unknown member is refused before anything is sent.

| `read` | Members | Example |
|---|---|---|
| `tenants` | `search`, `limit`, `offset` | `{"read": "tenants", "search": "harbour"}` |
| `applications` | `tenant`, `search`, `limit`, `offset` | `{"read": "applications"}` |
| `gateways` | `tenant`, `search`, `limit`, `offset` | `{"read": "gateways", "limit": 1000}` |
| `deviceProfiles` | `tenant`, `shared`, `search`, `limit`, `offset` | `{"read": "deviceProfiles", "shared": true}` |
| `devices` | `application`, `search`, `limit`, `offset` | `{"read": "devices", "application": "7d5cbb9e-8d1a-4b0f-9c36-0f4f4f1f7a11"}` |
| `multicastGroups` | `application`, `search`, `limit`, `offset` | `{"read": "multicastGroups", "application": "7d5cbb9e-8d1a-4b0f-9c36-0f4f4f1f7a11"}` |
| `deviceMetrics` | `device`, `from`, `to`, `aggregation` | `{"read": "deviceMetrics", "device": "0101010101010101"}` |
| `linkMetrics` | `device`, `from`, `to`, `aggregation` | `{"read": "linkMetrics", "device": "0101010101010101", "aggregation": "DAY"}` |
| `gatewayMetrics` | `gateway`, `from`, `to`, `aggregation` | `{"read": "gatewayMetrics", "gateway": "0102030405060708", "from": "2026-12-27T00:00:00Z"}` |
| `queue` | `device` | `{"read": "queue", "device": "0101010101010101"}` |
| `deviceEvents` | `device`, `seconds`, `limit` | `{"read": "deviceEvents", "device": "0101010101010101", "seconds": 10}` |
| `deviceFrames` | `device`, `seconds`, `limit` | `{"read": "deviceFrames", "device": "0101010101010101"}` |
| `gatewayFrames` | `gateway`, `seconds`, `limit` | `{"read": "gatewayFrames", "gateway": "0102030405060708"}` |

- `tenant` may be left out where the connection has a Tenant ID, and may name no other tenant there.
  The other identifiers are not held to that tenant: an admin key reads any device it names.
  `tenants` needs an admin key or a login token.
- `device` and `gateway` are 16 hexadecimal digits, in either case.
- `search` matches part of a name or an identifier.
- `shared` is `true` for the profiles the whole server shares and `false` for the tenant's own; without it both are listed.
- `limit` of a list is 1 to 1,000, 100 by default, and `offset` starts at 0.
  A warning says when rows remain and which `offset` reads them.

### Metrics

`aggregation` is `HOUR` (the default), `DAY` or `MONTH`, and `from` and `to` are times with a zone.
`to` is now by default, and `from` is 24 hours, 31 days or 12 months before it.
A range is at most what ChirpStack keeps: 48 hours of hours, 62 days of days and 24 months of months.
Minutes are not offered: ChirpStack answered 0 for every minute of a device that had sent.

**ChirpStack answers 0 for an interval with no data, the same as a measured 0.**
A gateway's packets per data rate are not a sum of the packets it received: after seven packets the count of their data rate read 1.
A device's states, such as a text its codec reports, are rows of kind `STATE` with no time.

### Events and frames

These three reads listen for `seconds`, 1 to 30 and 3 by default, and end sooner at `limit` entries, 1 to 500 and 50 by default.
ChirpStack first sends what it retains of the device or gateway, ten entries of each log by default, oldest first, and then what arrives.
**A window is not a history**, and every answer says so with the seconds it listened.
A window is also shortened to end a second before the call's own time limit.

`body` is the event or frame as ChirpStack wrote it, but for the key fields described below, and `data_hex` the event's payload.
An entry whose body is not JSON is shown with an empty body, and a warning counts such entries.
A device's frames hold the payload decrypted, a gateway's hold it encrypted.
ChirpStack writes the members of a decoded object in no fixed order, so one event read twice may show them in another order.
`dr` is ChirpStack's data rate index; its spreading factor and bandwidth depend on the region and stand only in a frame.

## Limits

- The tree lists 5,000 objects of a kind in a container, and says how many there are; a list request reads the rest.
  More than 5,000 tenants, or applications of one tenant, are refused with that advice.
- One answer is at most 8 MiB, and so is what one window reads.
  What 8 MiB decode to is not bounded further.
  An empty row takes two bytes, so a hostile or broken server can fit about 4,000,000 of them in one answer.
  Measured with 4,100,000 empty rows from a test server, read by the built package in its own Node.js process: the process peaked at 2.1 GB of resident memory for a queue, 1.9 GB for gateways and 1.3 GB for applications.
- An answer or a stream entry nested deeper than 254 levels is refused, because Studio carries no value nested deeper than 256.
- A list returns at most its `limit`, a metrics read the first 10,000 rows and a queue read the first 1,000 downlinks, whatever the server sends.
- A name in the tree is cut at 200 characters, and a server's text in an error at 500.
  One that holds the API key is withheld.
  One longer than 65,536 characters is left out, and a sentence that says so stands in its place.
- A cell of a payload or a body is cut at 65,536 characters.
- No call is retried.

Every cut of an answer in the editor is named in a warning.
A name cut in the tree, or a text cut in an error, ends in `...`.

## What is never shown

The package can call 19 methods of ChirpStack's API, all of them reads.
Its generated client holds no other, so no downlink, no queue flush and no change to an object can be sent, whatever the key allows.
It calls no method that answers a device's, a session's or a multicast group's keys, and none that reads an integration.

ChirpStack may still write a key into the body of an event or a frame, so every answer loses these fields, at any depth and in snake, kebab or camel case, before anything reads it:

- a field whose last word is `key`, `key_encrypted`, `token`, `password`, `secret` or `authorization`;
- `kek`, `kek_label`, `session_key_id` and `join_server_context`;
- the usual key names written as one word, such as `appskey`, `apikey` and `accesstoken`.

The rule reads the name alone, so a measurement called `door_key`, `water_token` or `public_key` is dropped too, while `hotkey`, `keys` and `key_count` stay.
Give such a measurement another name in the codec to see it.
An answer in the editor names the fields it lost in a warning, and a Source tab in a part of its own: at most 20 names, and never a value.
In a device's record its variables keep their names and lose their values, because integrations and codecs keep their secrets there.

**A codec script is shown as its author wrote it.**
A secret typed into the script is shown with it: keep such a value in a device variable instead.
A secret inside a decoded payload or a description is shown too, since no name tells it apart.

## Refusals that name two causes

ChirpStack answers a tenant's key the same way for an object that does not exist and for one the key may not read, so the package's sentence names both.
A list for a tenant or an application that does not exist answers no rows and no error to an admin key, and a warning says so.

ChirpStack writes every call to its own log at level INFO as `uri=/api.<Service>/<Method>`, so an operator can see each read this package makes.

## Reading a longer history

ChirpStack's PostgreSQL integration writes events into a database of its own, which Studio's PostgreSQL provider can read.
Never connect Studio to the database ChirpStack itself runs on: it holds the root keys of every device.
Use a role that may only read, and add an index on `time`, since the integration creates none.

## What it does not do

- The agent and MCP are closed: an answer names devices and may carry their payloads.
- Relays, FUOTA deployments, users, API keys and integrations are not shown.

These were not measured: relays, devices with end-to-end encryption, multicast setup commands, `ack`, `log` and `location` events, and fleets of more than 3,000 devices.

## The live check

`bun run live:chirpstack`, from the package's directory, starts ChirpStack 4.20.2 and what it needs in Docker, sends it real LoRaWAN frames through a gateway bridge, checks each kind of key, the tree, the sources and the reads under Bun, repeats the tree, the sources and the reads from the built bundle under Node.js, and compares ChirpStack's log with the package's method table.
