# gNMI

`@libredb/provider-gnmi` connects LibreDB Studio to one gNMI target, such as a router or a switch, and only reads it.
gNMI is OpenConfig's gRPC interface for a device's configuration and state.
The client speaks gRPC through the SDK's gRPC entry, over a descriptor generated from the proto files of openconfig/gnmi v0.14.1 (`src/proto/`).

The package serves one engine, `gnmi`.
The tree shows the target's top-level nodes, and the Keys panel walks the nodes below them one level at a time.
A click on a node opens its source.
The menu of its row offers two reads, "Read as rows with Get" and "Read as rows with Subscribe ONCE".
Each writes its read request into the editor and runs it at once.
The request names no `depth`, so it reads everything below the node.
A target without Get, such as lemming, needs the second: the first always fails there, and its error names `once`.
The editor runs one read request at a time.

## Only reads

The client holds three calls: Capabilities, Get and Subscribe.
The descriptor has no Set and none of its messages, and every Subscribe is built in one place with mode ONCE (`src/grpc-client.ts`).
Depth is the only extension it can send.
This holds on every target, whatever rights the account has.
A read-only account on the device is still recommended.

Agent execution and MCP are closed for this engine.
A device's configuration holds secrets under names no list completes, and a target that hides a node from an account answers as if the node were empty.

## Connection fields

- Host and Port: a name or an address, and 9339 by default, gNMI's registered port.
  Many devices listen on another port, so check the device's own configuration.
- User and Password: optional, and sent as metadata with every call.
  A password without a user is refused.
- Path origin, `pathOrigin`: the schema namespace every path is asked in, empty by default.
  lemming answered nothing for `/interfaces` without `openconfig`, and sysrepo-gnmi refused `openconfig` and takes an empty origin or `rfc7951`.
  The `cli` origin is refused, because its values are command-line text.
- Target name, `prefixTarget`: only for a gateway or a collector in front of several devices.
  No target with several devices was tested.
- SSL mode: `require` encrypts and checks nothing, `verify-system`, `verify-ca` and `verify-full` check the certificate.
  A client certificate and its key are sent when they are filled in.
- The consent for a connection without TLS.
  Without an SSL mode the connection is refused unless the host is this machine, an SSH tunnel carries it, or the consent is ticked.
  This holds without a password too, because the device's configuration would cross the network readable.
  A failed TLS connection is never tried again without TLS.

An SSH tunnel is offered, and the certificate is then checked against the host in the form, not against the tunnel's end.

## What the open proves

The open asks for Capabilities, then sends Subscribe ONCE on the root with `updates_only`, which asks for no values.
A target that does not serve Capabilities still opens, and its version is then unknown.
Capabilities proves nothing about the credential: gnxi answered it to a wrong password and then refused the Subscribe.
Where a target refuses the form of the second read, the connection opens and Test Connection says that the credential was not proved.
The health check sends the same read again.

Test Connection also sends that read once without a user name and password, and warns when the target answers it all the same.

## Levels and paths

A level is read with Get of `<path>/*` and the Depth extension at 1.
Where the target answers UNIMPLEMENTED, INVALID_ARGUMENT, NOT_FOUND or nothing, the level is read with Subscribe ONCE of the path instead.
Any other failure is shown and does not take the second way.
The overview says how the last level was read.

gNMI has no paging, so every page of a level reads the whole level again.
On sysrepo-gnmi one read of 5,000 interfaces took about 0.45 seconds and 0.7 MB.

A list entry is one folder, named with its keys in the order of their names: `interface[name=Ethernet1%2F0]`.
In the Keys panel the characters `/`, `%`, `[`, `]`, `=` and control characters of a key value are percent-encoded.
A module prefix is shown where the target writes one: always on a top-level node, and below it where the module changes, such as `libredb-gnmi-fixture:top/libredb-gnmi-augment:added`.
The columns of a table follow the same rule.
The `path` column and the paths inside a source show the target's own spelling, which may repeat a prefix or leave it out.

Four things a level cannot show:

- A target may leave out, at Depth 1, a child that holds only containers, and gives no sign of it.
  sysrepo-gnmi listed such children.
- A list inside the one JSON value of a level read with Subscribe ONCE is one key and not a folder, because the JSON does not say which members are the list's keys.
- The tree's list of top-level nodes has no place to say that it was cut or broken off; the count beside it says so.
- A list entry whose key is itself key material has no name that can be shown.
  The Keys panel says how many such entries it left out.

A node's source is its value as JSON.
A folder is read one level deep, and a target may leave its containers out of that answer without a sign: sysrepo-gnmi does.
The Keys panel lists them.
The source is the list of the leaves below the node where the target answers in leaves, or answers the Get with one of the three statuses above and is then read with Subscribe ONCE.

## Read requests

A request is one JSON object.

```json
{ "get": "/interfaces/interface[name=Ethernet1/0]", "depth": 2 }
```

```json
{ "once": "/interfaces/interface[name=eth0]/state", "origin": "openconfig" }
```

| Key | Value | Default |
|---|---|---|
| `get` or `once` | One of the two: a path, or a list of 1 to 16 paths | |
| `type` | With `get`: `ALL`, `CONFIG`, `STATE` or `OPERATIONAL` | `ALL` |
| `depth` | With `get`: 1 to 64 | No limit |
| `origin` | As Path origin; an empty text clears it for this request | The connection's |
| `limit` | 1 to 10,000 rows | 1,000 |

Paths use gNMI's own text form: a key value is written as it is, with `\` before `]` and before `\`.
`*` stands for any one element or key value, where the target supports it.
`...`, a path that names no node (`/`, `/*`) and anything that writes or stays subscribed are refused before anything is sent.
A target that ignores `type` or `depth` gives no sign of it: sysrepo-gnmi answered `STATE` with the configuration too, and gnxi ignores `depth`.

A `get` whose values are all objects gives one row for each list entry, its keys first.
Every other `get` gives a path and a value for each node, and a `once` adds the value's type and the target's timestamp in nanoseconds.
A table has at most 500 columns, and a warning says how many it holds when it has more.
The keys on the paths take the first columns.
The JSON does not say which members are the keys of a list inside it, so such a key takes its turn with the other members and can be left out.
Every cell is text, so 64-bit numbers stay exact.

## What is withheld

The value of a node that holds key material is dropped before it reaches a row, a source text or an error, and a request that ends on such a node is refused.
A node is known by its name (`src/withheld.ts`): names such as `authentication-key`, `secret-key` and `key-string`, and every name that ends in `password`, `passphrase`, `secret`, `psk` or `private-key`.
A node called `key` is withheld where its value holds no nodes, as in ietf-snmp-usm, and shown where it is a list or a container of keys, as in OpenConfig.
As the key of a list entry on a path, `key` only tells entries apart and is shown, and so is a node below it that repeats its value.
In a list inside a JSON value nothing says that `key` is the list's key, so there it is withheld.
The names were checked on 2026-12-28 against the OpenConfig models at v5.11.0 and these IETF modules, with the modules of their families: ietf-bfd, ietf-crypto-types, ietf-i2nsf-ike, ietf-i2nsf-ikeless, ietf-isis, ietf-key-chain, ietf-keystore, ietf-mpls-ldp, ietf-ntp, ietf-ospf, ietf-pim-base, ietf-rip, ietf-snmp, ietf-snmp-usm, ietf-ssh-client, ietf-ssh-server, ietf-system, ietf-system-tacacs-plus, ietf-tcp-client, ietf-tls-client, ietf-tls-server, ietf-truststore and ietf-vrrp.
A container with such a name is dropped with everything in it.
A value in the ASCII, Any or protobuf form is dropped too, because it cannot be searched for such names.
The answer says how many values were withheld and shows none of them.
The Keys panel lists a withheld node by its name, since only its value is secret.

A vendor's own name for a secret that is none of these is shown as any other value.
SNMP community names are shown.

## An empty answer

A target does not say why it answered nothing.
On lemming with a path policy loaded, an account without a right to `/system` got the same empty answer as for a path that does not exist (measured on 2026-12-28).
So every empty answer says that the path may hold no data, may be hidden from this account, or may need a Path origin.

## Limits

- One answer: 16 MiB.
  A Get over it is refused, since it is one message; a stream is cut there and says so.
- One answer: 1,000,000 fields and values.
  The fields are counted before anything is decoded and the values of its JSON before it is parsed, and a prefix counts again for every update under it.
  A Get over it is refused, since it is one message; a stream is cut there and says so.
  A stream of which nothing fits is refused.
  An update of the tested targets cost 14 to 24 of them, so a stream is often cut here before it has brought 50,000 updates.
- 50,000 updates in one read, 10,000 rows, 500 columns, 65,536 characters in one cell.
- 16 MiB of characters in the text of a source, which is cut there and says so.
  Studio cuts a source again at a bound of its own, 1,000,000 characters.
- JSON nested deeper than 64 levels is refused.
- A read waits 30 seconds, and each step of an open 10 seconds.

## Tested against

Measured on 2026-12-28, each target pinned by a digest or by the SHA-256 of its source (`tests/fixtures/docker/`, `tests/live/containers.ts`).

| | sysrepo-gnmi, with sysrepo 4.5.4 and libyang 5.4.9 | openconfig/lemming | `gnmi_target` of google/gnxi |
|---|---|---|---|
| Capabilities | 0.7.0 | Not served | 0.8.0 |
| Get | Yes | Not served | Type `ALL`, no `*` |
| Subscribe ONCE | One JSON value for each node asked for | One typed value for each leaf | One typed value for each leaf |
| Levels read with | Get | Subscribe ONCE | Subscribe ONCE |
| A path that is not there | Empty | Empty | NOT_FOUND |
| TLS | Not served | Yes | Yes, with a client certificate |
| Password check | Not served | Only with a policy | Yes |

No vendor's device was tested.
sysrepo-gnmi's source names TLS and password checks as still to be written, so the fixture runs it without either.

`tests/live/gnmi-live.ts` starts the three targets in Docker and checks the package against them, under Bun and under Node.js; its head says how to run it.
`tests/live/gnmi-capture.ts` writes the answers the package's tests replay.
