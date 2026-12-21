# SNMP

`@libredb/provider-snmp` connects LibreDB Studio to one SNMP agent over UDP, with SNMPv2c reads only.
The wire is the package's own: a BER codec (`src/ber.ts`), the message layers (`src/message.ts`) and one UDP socket over `node:dgram` (`src/client.ts`, `src/transport.ts`).

The package serves one engine, `snmp`.
The tree lists the tables and scalar groups of the ten MIB modules the package bundles (`src/mib-modules.json`), so listing and describing ask the agent nothing.

## Connection fields

The manifest's connection group holds four fields.

- Host, `host`: the agent's name or address.
  An empty host is refused.
- `port`, which the manifest gives no label of its own: the agent's UDP port, 161 by default. A port outside 1 to 65535 is refused.
- Community, `password`: the read community.
  An empty community is refused.
- Send the community in clear to an agent that is not on this machine, `allowInsecureAuth`: the consent to send the community to an agent that is not on loopback.

Every connection is SNMPv2c (`src/connection-options.ts`).
The package carries SNMPv3's user-based security model (`src/usm.ts`, `src/v3-message.ts`), but no connection field reaches it.
A field of the wrong type is refused by name, and no refusal carries the community.

No TLS mode is offered.
No SSH tunnel is offered: the manifest's sentence says the tunnel forwards TCP and SNMP travels as UDP.
An open handed a tunnel's far end is refused with that sentence before any lookup (`src/provider.ts`).

## What it supports

### Console execute

- The console takes one statement of four commands (`src/statement.ts`):
  - `get OID [OID ...]`: the named instances;
  - `next OID [OID ...]`: the instance after each;
  - `walk SUBTREE`: every instance under a subtree;
  - `table ENTRY`: a conceptual table's rows by index.
- An OID is written numerically or by a name the bundled modules define, such as `sysDescr.0` or `ifTable`.
- A walk is bounded by 5,000 rows, 5,000 requests, 4 MiB inbound and 30 seconds, and a GetBulk asks for at most 50 repetitions (`DEFAULT_WALK_BUDGET` in `src/statement.ts`).
- Each request waits five seconds, never past what the call has left (`src/time.ts`).
- An octet string is shown as text only when it is showable text, and as hex otherwise (`src/values.ts`).

No span of a statement is SQL text: a statement names objects to read and no verb.

### The other calls

- The tree: a described table carries its columns with their syntax, access and identifier, and its index; a described scalar group carries its scalars.
  A tree click writes `walk` and the name clicked (`src/requests.ts`).
- Health: one Get of `sysUpTime.0` and `sysDescr.0`, answering the uptime, the description and the round trip time.
- The overview panel: the agent's description as its version, and its uptime.
- Agent mode and MCP's `run_snmp_read`, through the request language `snmpget` (`src/agent-statement.ts`, `src/agent-read.ts`).
  A request is one of the console's four commands, at most 4,096 characters.

Every console result carries the connection's cautions as warnings, among them that SNMPv2c has no authentication, so an answer can be forged by anything that can reach the connection.

## What it refuses

### Read-only

The package writes nothing.
Read-only is the shape rather than a mode: the statement grammar holds four read commands and a read request names no verb, so the package decides alone that a statement reads.
The valve reads every outbound datagram again and refuses any PDU other than GetRequest, GetNextRequest and GetBulkRequest before the send (`src/valve.ts`).
Cancel, transactions, Source, key scan and maintenance are not offered, and table DDL is refused.

### What the console refuses

The console refuses, before any datagram is sent:

- any command other than the four, such as `set` or a Net-SNMP tool line;
- a name the bundled modules do not define;
- an OID outside the SMI's bounds: more than 128 sub-identifiers, one above 2^32-1, or a descriptor longer than 64 characters;
- more than 400 objects in one request.

A connection to an agent that is not on loopback is refused unless `allowInsecureAuth` is ticked, because the community travels in clear in every datagram.
Only `127.0.0.0/8`, `::1` and `localhost` count as loopback; any other name does not.

## Agent mode and MCP

Agent mode and MCP's `run_snmp_read` refuse or withhold more than the console (`SNMP_WITHHELD_SUBTREES` in `src/agent-statement.ts`):

- The withheld subtrees are the SNMPv3 user, view, community, target, notification and proxy modules, the SSH, TLS and transport security model modules, the Diffie-Hellman key-change objects, Net-SNMP's access control and extension objects, the commands the agent runs and what they print, the running processes (`hrSWRun`), and two Cisco configuration and flash copy tables.
- A `get` or `next` inside one answers a row typed `withheld` with no value, a `walk` or `table` steps over each one in its subtree, and a walk starting inside one is refused.
- A result past the row, byte or time budget is refused, never cut, and so is a walk the agent left unfinished.
- The console and the overview are refused on an agent-mode session, each with its reason.
  Health stays.
- The tree lists no object inside a withheld subtree.

## Measured against a live server

The manifest's `compatibility` names Net-SNMP snmpd `5.9.4+dfsg-2+deb13u1` on `debian:trixie-slim` at digest `sha256:a29215f6a35e51e22adffa17f89e9d2ef06214e64a2bad10d765c46aea49f11f`, the image `tests/fixtures/docker/Dockerfile` builds.

`tests/live/snmp-live.ts` drives a built Studio against that agent.
It checks Test Connection with the fixture's community, with a wrong community (silence) and on a port with nothing on it, `get sysName.0`, a walk of a sixteen-object subtree and of `system`, a table by index, an object the agent lacks, a `set` and a Net-SNMP tool line refused, the bundled catalog and a described table's columns against a walk of it, health and the overview, and that the agent's values are unchanged after the run.

`tests/live/snmp-mcp-read.ts` drives Studio's MCP endpoint against the same agent.
It checks that `run_snmp_read` answers a get, a next, a walk and a table, that a walk of the SNMP modules answers no row inside a withheld module and names each one it stepped over, that a get inside a withheld subtree answers a withheld row with no value, and that a set, a trap, a Net-SNMP tool line and a walk inside a withheld subtree are refused with nothing sent.

`tests/live/snmp-evidence.ts` takes the replayed capture `tests/fixtures/captures/agent.json` again from the fixture.

## Security notes

The agent's address is answered once per open by the egress service Studio passes on each call, and the socket connects to the address that service answered (`src/egress.ts`).
The socket is given no lookup of its own, so no second resolution can answer another address.
A call without the service addresses nothing, and a refusal from it reaches Studio unchanged.
With `DB_HTTP_BLOCK_PRIVATE_HOSTS` on, that service refuses an agent at a loopback, private or other non-public address, given as a literal or as a name, before a socket exists, for every connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off.
Whether or not the flag is on, the service refuses link-local addresses and AWS's IPv6 instance metadata address for every connection.
See https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .

Over SNMPv2c an agent that rejects the community answers exactly as one that is not there, so an unanswered probe names both possibilities (`src/errors.ts`).
Request ids come from `node:crypto`, not from a counter (`src/provider.ts`, `src/agent-client.ts`).
The community is no principal: the agent's own view decides what it reaches, and agent mode withholds its subtrees whatever that view grants.
