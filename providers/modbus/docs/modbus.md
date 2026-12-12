# Modbus

`@libredb/provider-modbus` serves the `modbus` engine, displayed as Modbus: read-only Modbus TCP reads of a device or a gateway through the register map a connection keeps, the map's points as the object tree, and the agent's reads paced per device and bounded per run.
The manifest, `libredb-provider.json`, is the source of every declared fact below.
The package has no run-time dependency: its client is its own, over `node:net` and `node:tls`.

Modbus has no discovery: no request lists the units, tables, registers or names a device holds, and no register carries a name, a type or a unit.
So the object tree is built from the register map the connection keeps, never from the device, and a connection with no map can read only by address.

| Modbus | Studio |
|---|---|
| One device or gateway address | One connection |
| A unit id behind it | A unit in the tree, the one container level |
| The four tables | The four object kinds: coil, discrete input, input register, holding register |
| A point the register map names | A row of its table's kind under its unit |

## Connection

The fields are the manifest's `connection.fields`: `host`, `port` and `registerMap`, with port 502 by default.
There is no credential field of any kind, because Modbus TCP defines no authentication.
`registerMap` is declared by the package (`connection.declaredFields`) with the `public` class: a JSON list of points, each with its name, unit id, table, zero-based PDU address, type and optional unit of measure (`src/register-map.ts`).
A map is read at most 64 KiB long, and a fault in it is refused as configuration, naming the point it is in.
A connection that keeps no map opens with the manifest's empty register map caution: the address answered a TCP connection, and nothing was read from the device.

### TLS

The TLS modes are the manifest's `connection.tls.modes`: `disable` is plain TCP, `require` encrypts without checking the certificate, and each `verify-` mode checks the chain and the host name unless the connection carries `rejectUnauthorized: false`.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
A client certificate and key are given both or neither (`src/connection-options.ts`).
MODBUS/TCP Security listens on port 802, and a device there is reached by naming that port: the connection's own port is always dialled.
Revocation is not checked.

### SSH tunnel

The manifest offers the SSH tunnel (`connection.sshTunnel.offered`).
Studio opens the tunnel, hands the package its local end as `host` and `port`, and hands the far end as `tunnelFarEnd`.
The package dials the local end, and checks the device's certificate against the far end's host.

### Where Studio connects

Every read, the open's dial and health each open a socket of their own and destroy it when they end, so nothing is held open between reads and a device that serves one client at a time stays free for the plant's own client.
Every socket dials through the open's egress service (`src/client.ts`), and a refusal the service raises reaches Studio unchanged; a dial handed no egress service is refused before any socket opens.
A dial has 3 s and each request 3 s, and a device that answers nothing is a timeout rather than a socket left waiting (`src/constants.ts`).

## What it supports

The manifest's `calls` offer `console.execute` (honouring `offset` and `readOnly`), `objects.tree`, `monitoring.panel` for the overview panel alone, and `health`.
No source, key scan, cancel, transaction, maintenance or pool statistics are offered.

The console text is one JSON object in one of three shapes, told apart by its keys and never guessed (`src/request.ts`):

- `{"read": ["name", ...]}` reads points the register map names, in as few block reads as the protocol allows, a block split wherever the map names no register (`src/plan.ts`);
- `{"unit": 1, "table": "holding_register", "address": 0, "count": 10}` reads one block of one table, unit 1 to 255, at most 125 registers or 2,000 bits, and may add `type`, `wordOrder` and `byteOrder` to decode registers;
- `{"identify": "basic"}` reads the device identification objects at the basic, regular or extended level.

A point read answers `point`, `unit`, `table`, `address`, `type`, `raw`, `value` and `unit_of_measure`; a range read answers `unit`, `table`, `address`, `raw` and `value`; identification answers `object_id`, `name` and `value` (`src/read.ts`).
The console's page is applied to the read it sends (`src/page.ts`): a range is paged by its addresses, a points read by the names in the order the request gives them, and an identification read after its walk.
The `address` column is exempt from masking (the manifest's `policy.maskingExemptColumns`): it is the PDU register number the row answered for, not a postal address.

The tree lists the map's units, and under each unit the map's points of each of the four kinds; a count with no map is unavailable rather than zero (`src/tree.ts`, `src/objects.ts`).
A point click and Generate Query both write `{"read": ["name"]}` for the clicked point, and a unit with no point writes a range by address at that unit (`src/requests.ts`).

The overview panel is answered from the map with nothing sent: version `Modbus TCP`, uptime "unknown", one connection, and the map's point count.
Health reads the point the map names first, at its unit, or with no map makes a bare dial, since a gateway accepts a TCP connection for a unit that is absent behind it.

## What it refuses

The manifest's `policy.writeReach` is `none`, every write path in `safeguards.writePaths` is `absent`, and the editor's proof is `assertOutboundAllowed` in `src/valve.ts`.
The encoder builds four read function codes (Read Coils, Read Discrete Inputs, Read Holding Registers, Read Input Registers) and Read Device Identification (43/14), none of which takes a function code from its caller (`src/pdu.ts`).
The valve re-reads every outbound frame before it is written to the socket and refuses every other function code.

An unknown key, a table Modbus does not have, a type the package does not decode, a count that does not divide by the type's span and a range that ends past the table are each refused before anything is dialled, naming what is wrong.
A fault in the console request is a query failure, a fault in the register map or a value that will not decode as the map declares it is a configuration failure, a socket that errors, closes or carries an unreadable frame is a connection failure, and a device's silence is a timeout (`src/errors.ts`).
A device's exception response is answered with the sentence its exception code means, such as an address the device does not have or a gateway that found no path to the unit (`EXCEPTION_SENTENCES` in `src/pdu.ts`).

## Agent mode and MCP

Agent mode reads the device through the same request builders and the same valve as the console.
The request language is `modbusread`, stated in the manifest's `statementLanguageData`; its reader is the console's parser with no register map in hand (`src/language.ts`), the map's names being checked when the read runs.

- Agent reads of one device never overlap across every run and connection of the server process, and a 1,000 ms gap follows each from its socket's close (`src/agent-pacing.ts`).
- One run sends at most 64 device requests, and a read past that bound is refused (`src/agent-read.ts`).
- A read past the row, byte or time budget is refused, never truncated, and a read whose turn on the device would come after its deadline is refused before anything is sent.
- The console and the overview panel are refused on an agent-mode session.

MCP has no Modbus tool: the manifest's `mcp` does not declare the engine exposable, because MCP has no run, so nothing would bound a client's device requests across calls, a cancelled call keeps the device's lane until its read's own deadline, and no MCP surface lists the register map's points.

## Measured against a live server

The manifest's `compatibility` names `oitc/modbus-server` 2.3.0 at `sha256:32bfe144512e1f070cf7e7e2513cdcb774d74db142ee5dbad45b21d6d705ab97`, the image `tests/fixtures/docker/compose-service.yml` pins; it wraps pymodbus, and `tests/fixtures/docker/modbus_server.json` sets the values of its four tables.

- `tests/live/modbus-live.ts` (`bun run live:modbus`) drives a built Studio serving this package against that device: the four tables read as ranges and as named points, reads past the end of a table, the refusals before anything is dialled, Test Connection with and without a map, the tree, health, a port with nothing on it, and the device still answering another client with its tables unchanged afterwards.
  With `--strict` it fails unless the device's digest is the manifest's.
- `tests/live/modbus-ready-probe.ts` (`bun run live:ready`) asks whether something speaks Modbus at an address, and whether its tables are the fixture's, with frames built by hand.
- `tests/fixtures/2.3.0/agent-boundary/boundary.json`, read by `tests/unit/agent-boundary.test.ts`, is a frozen capture of what the agent path met at the pinned device and at a single-client libmodbus device (`single-client/`): the pacing between two agent reads, the lockout a single-client device puts on a second client, and raw write requests sent outside Studio.
  `run.sh` beside it starts both devices; the live check does not repeat those probes.

## Security

Every socket is dialled through the egress service Studio hands each call; the address rule is Studio's, the package adds none of its own, and `tests/unit/egress.test.ts` holds that a refusal of the service reaches the caller unchanged.
Over TLS through an SSH tunnel, the device's certificate is checked against the far end's host, never the local forward, as `tests/unit/tls-identity.test.ts` holds on a real TLS socket.
