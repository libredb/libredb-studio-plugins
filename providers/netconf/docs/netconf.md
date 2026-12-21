# NETCONF

`@libredb/provider-netconf` connects LibreDB Studio to one network device over NETCONF on SSH, and only reads it.
The SSH client is ssh2, bundled by the package's build, with the package's own NETCONF framing (`src/session.ts`), the SDK's XML reader (`src/xml.ts`) and the package's own YANG reader (`src/yangtree.ts`).

The package serves one engine, `netconf`.
The tree has two container levels: the datastores the device names, then the YANG modules its library reports as implemented.
A module lists its top-level data nodes, and the Keys panel walks the nodes below them one level at a time.

## Connection fields

The manifest's connection group holds seven fields.

- `host` and `port`: the device's address, port 830 by default. A port outside 1 to 65535 is refused.
- `user`: the device account. A connection without one is refused.
- `password`, `privateKey` and `privateKeyPassphrase`: the account's credential. A connection with neither a key nor a password is refused before anything is dialled (`src/connection-options.ts`).
- Host key fingerprint, `hostKeyFingerprint`: the device's SSH host key, as the `SHA256:` line `ssh-keygen -lf` prints, `SHA256:` followed by 43 base64 characters (`src/hostkey.ts`).
  It is required: an MD5 fingerprint or an empty field is refused.
  The dialog saves it trimmed.

Only Host key fingerprint has a label in the manifest; the other fields carry no label of their own there.
Host key fingerprint is a NETCONF field only: a seeded connection of another engine that carries it is refused with the manifest's `seedOnly` sentence.

The device's host key is compared with the fingerprint during the SSH handshake, before any credential is sent.
A key that does not match is refused, naming both fingerprints, and a re-key whose key no longer matches ends the session.

No TLS mode is offered: SSH is the transport, and the host key fingerprint authenticates the device.
An SSH tunnel is offered.
Through a tunnel, the package dials the tunnel's local forward and names the far end, the device, in its messages.

ssh2 is handed only the socket, the account, the connection's own credential, a ready timeout and the host key check: no SSH agent and no keyboard-interactive login (`src/node-ports.ts`).

## What it supports

- The console takes one JSON read request, such as `{"datastore": "running", "path": "ietf-interfaces:interfaces", "limit": 100}` (`src/read-request.ts`).
  The datastores running, candidate and startup are read with `get-config`, and operational and intended with `get-data`.
  The path names its module on its first node, then one name per level, with a list entry's keys after `=` and a `/` in a key written `%2F` (`src/keypath.ts`).
  The limit is 1,000 rows when left out.
  A list is answered one row per entry, and a leaf or leaf-list one row per value in one column named after the node.
  A list of more than 10,000 entries, or a cell of more than 64 KiB, is cut with a warning (`src/rows.ts`).
- A node's Source is its module's YANG text from `get-schema`, and a key's Source is the entry's XML as the device sent it.
- A tree click writes the console's read request for the node clicked (`src/tree-request.ts`).
- The Keys panel: a prefix walk with `/` as separator, one level at a time, 500 keys a page by default and 1,000 at most (`src/key-scan.ts`).
  A level folds a list's entries into one folder named by the list, so a keyed entry is reached by typing its key path.
- Health: the size of the YANG library, and `unknown` as the cache figure.
- The overview panel: whether the device serves NMDA, and the counts of its datastores and modules.
- Agent mode, through the request language `netconfrpc` (`src/agent-statement.ts`, `src/agent-read.ts`, `src/agent-client.ts`).
  A request is the console's read request, or `{"schema": "<module>"}` for one module's YANG text, at most 4,096 characters.

The hello waits at most 15 seconds and a request at most 120 seconds, or less when the call has less time left.
A message is at most 16 MiB and the framing buffer at most 32 MiB (`NETCONF_SESSION_LIMITS` in `src/open.ts`).
The package holds one NETCONF session per connection.

## What it refuses

The package writes nothing: the request builder (`src/requests.ts`) writes only `get`, `get-config`, `get-data`, `get-schema` and `close-session`, and the manifest's `safeguards.writePaths` names it as the proof.
The console refuses a request holding a write word, such as `edit-config`, `commit` or `lock`, with "This provider reads a device and does not write to it", before anything is sent (`src/provider.ts`).
Cancel, transactions and maintenance are not offered, and table DDL is refused.

A read request is refused, each by its own rule (`src/request-rules.ts`), when it is not JSON or not an object, names no datastore or no path, names a datastore NETCONF has none of, holds a field the request form does not name, writes a key twice, has a bad limit, names no module on its first node, holds a name outside the YANG identifier grammar, or holds a bad percent escape or the end-of-message separator in a list key.

The Keys panel refuses a walk of every key, a prefix that does not end with the separator or names only a datastore and a node, and a cursor from another level.

## Agent mode

Agent mode refuses or withholds more than the console (`src/agent-withheld.ts`):

- A path into, or the schema of, `ietf-keystore` or `ietf-netconf-acm` is refused before anything is sent.
- Before every read the package reads the device's YANG library and module texts and withholds: those two modules whole, every node marked `nacm:default-deny-all`, every leaf typed `crypt-hash`, the private key, key and password choices of `ietf-crypto-types`, every leafref that may point at a withheld node or does not resolve, every leaf whose type names a typedef no module declares, and every entry of a list keyed by a withheld leaf.
  A path naming a withheld node is refused, and a withheld node in an answer reads `[withheld]`.
- A list past the limit or the row budget, an answer past the byte budget and a read past the time budget are refused, never cut.
- The console, a node's Source, a key's XML and the overview are refused on an agent-mode session, each with its reason.

NETCONF is not served over MCP: the manifest states no `mcp.exposable`, which reads as false.

## Measured against a live server

The manifest's `compatibility` names NETCONF 1.0 and 1.1, tested on 1.1 against Netopeer2 2.8.7 with libnetconf2 4.4.10, libyang 5.8.6 and sysrepo 5.1.0.
The fixture (`tests/fixtures/docker/Dockerfile`, `compose-service.yml`) builds that image from four source tarballs checked against `SHA256SUMS`, on `debian:trixie-slim` pinned by digest.

`tests/live/netconf-live.ts` drives a built Studio against that device.
It checks Test Connection with a password and with an encrypted key and its passphrase, a wrong host key fingerprint refused as a connection failure, a wrong password refused by the device as an authentication failure, and a closed port.
It checks a console read of `ietf-interfaces` with a limit, an entry addressed by a key holding a slash, a path ending at a leaf, a write and an SQL statement refused before anything is sent, the tree, a module's YANG text as Source, a key level, health and the overview, and that the interface list is unchanged after the run.
It does not cover agent mode or an SSH tunnel.

`tests/live/netconf-agent-boundary.ts` records what the device answers at the agent-mode boundary into `tests/fixtures/2.8.7/agent-boundary/boundary.json`, which `tests/unit/agent-boundary.test.ts` reads.
`tests/live/netconf-evidence.ts` takes the session capture `tests/fixtures/session.json` again from the fixture.

## Security notes

The one socket the package opens dials through the egress service Studio passes on each call, and a call without it dials nothing (`src/egress.ts`).
A refusal from that service reaches Studio unchanged.
With `DB_HTTP_BLOCK_PRIVATE_HOSTS` on, that service refuses loopback, private and other non-public addresses for every NETCONF connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off.
Whether or not the flag is on, the service refuses link-local addresses and AWS's IPv6 instance metadata address for every connection.
Through an SSH tunnel that service checks only the tunnel's local forward, so a tunnelled connection the flag covers is refused while it is on; Studio refuses a far end written as a link-local address, AWS's IPv6 instance metadata address or an IPv6 address with a zone before it opens the tunnel, and a far end given as a name is resolved by the SSH server and not checked.
See https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .

Agent mode's withholding is the package's own: nothing on the device is proved to hold those nodes out, and a read-only device account can still read password hashes and keystore entries.
