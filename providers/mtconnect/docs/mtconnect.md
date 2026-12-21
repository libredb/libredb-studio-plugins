# MTConnect

`@libredb/provider-mtconnect` connects LibreDB Studio to one MTConnect agent over the agent's REST interface, with HTTP GET requests only.
The client is the package's own (`src/client.ts`), over the SDK's text transport, and the agent's XML is read by the SDK's bounded XML reader under the package's bounds (`src/xml-bounds.ts`).

The package serves one engine, `mtconnect`.
The tree shows the agent's devices, each holding its data items, its conditions and its assets.
A result is one row per observation, with the values as the agent printed them.

## Connection fields

The manifest's connection group holds three fields.

- Host, `host`: the agent's host.
- `port`, which the manifest gives no label of its own: the agent's port, 5000 by default.
- Path prefix, `apiPath`: the path a reverse proxy puts in front of the agent, such as `/mtc`.
  It is optional, must begin with `/`, and may hold no empty, `.` or `..` segment, no query, no fragment, no percent-encoding and no spaces (`src/connection-options.ts`).

There is no credential field.
The agent's own interface takes none.

TLS takes the modes `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` is plain HTTP and every other mode is HTTPS.
`require` encrypts without checking the certificate, and every `verify-` mode checks it.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
A client certificate needs its key and a key needs its certificate.

An SSH tunnel is offered.
The package dials the tunnel's local end and checks the certificate against the tunnel's far end, the agent the user named.

## What it supports

- The console takes one request line, GET implied, with optional `#` comment lines.
  It runs nine routes: `/probe`, `/current`, `/sample` and `/assets`, each for every device or for one (`/{device}/current`), and `/asset/{assetIds}` (`src/routes.ts`).
- The tree, with an asset's Source tab: the agent's answer to `GET /asset/{id}`, kept byte for byte.
  No other kind has a Source.
- A tree click writes `GET /{device}/current` after a comment line naming the item clicked (`src/requests.ts`).
- Health, read from the Header of a `/current` answer: the instance, the buffer size and the sequence window, with every field the agent cannot answer reading `unknown`.
- The overview panel, the one monitoring panel the manifest offers.
- Agent mode and MCP's `run_mtconnect_read`, through the request language `mtconnectread` (`src/agent-statement.ts`, `src/agent-read.ts`).
  Each read sends two GETs, one at a time: `/probe`, then the request.

A session reads the buffer's sequence window when it opens.
A sequence the guard finds outside that window is checked once more against a fresh window before it is refused, so a session keeps reading as the buffer moves.
A console read is capped at 10,000 rows, and a cut result says so.
Each route's answer is capped in bytes: 12 MiB for `probe`, 16 MiB for `current`, 8 MiB for `sample` and `assets`, and 2 MiB for `asset` (`src/client.ts`).
A session keeps one request in flight, and all sessions of the process together at most four, with at most 64 calls waiting (`src/provider.ts`, `src/limiter.ts`).

## What it refuses

The package writes nothing: every route of its table is a GET with no body (`src/routes.ts`), and the client has no method argument.
Before any socket opens, the guard (`src/guard.ts`) refuses:

- a method other than GET, and a second request line;
- a scheme or a host, a `#` fragment, a trailing slash, or a route outside the table;
- a device the agent does not serve;
- a query key the route does not take, a repeated key, and a malformed percent escape;
- the keys `interval`, `heartbeat` and `frequency` (streaming), `format` and `pretty`;
- a sequence outside the buffer's window, `to` below `from`, and a `count` of zero or past the buffer or the 10,000-row cap;
- a `path` outside the supported XPath subset, longer than 4096 bytes encoded, or with more than 32 alternatives;
- a request longer than 8192 bytes, and a device or asset id segment longer than 256 bytes encoded;
- a `removed` value other than `true` or `false`.

An answer whose root is not an MTConnect document, such as a reverse proxy's sign-in or error page, is refused by name and never read as an MTConnect answer.
An agent's `MTConnectError` document is answered with its message and error code.
Cancel, transactions, key scan and maintenance are not offered.
Table DDL is refused: the manifest's `migrationDdl` says a data item's shape is the agent's device model, not columns a client can change.

## Agent mode and MCP

Agent mode and MCP's `run_mtconnect_read` refuse more than the console:

- a request longer than 4096 characters;
- a `path` other than `//DataItem` alternatives with equality tests on `@id`, `@name`, `@type`, `@subType` or `@category`, holding a value a readable data item holds;
- a `count` past the row budget, before anything is sent;
- an answer past the row, byte or time budget, which is refused rather than cut;
- the console, health and the overview on an agent-mode session, each with its reason (`src/agent-surface.ts`).

Agent mode withholds the agent's own adapter connections: the `Adapter` components under the agent's own device, whose names, data item ids and `ADAPTER_URI` values carry the adapter's network address (`src/agent-withheld.ts`).
Each withheld item is counted, never answered.
In an asset, every URL's user name, password, query string and fragment reads `[withheld]`.
The agent-mode tree lists no assets, because the device model does not hold them.

## Measured against a live server

The manifest's `compatibility` names the agent image `mtconnect/agent` 2.8.0.4 at digest `sha256:c42f90850ab70d65ae5e73b14392b3041ed51065bd7bf287658db6f7260df641`.

`tests/live/mtconnect-live.ts` drives a built Studio against that agent and its adapter (`tests/fixtures/docker/init`).
It checks the agent's digest against the manifest's tested image (with `--strict`, a digest it cannot read fails the run), Test Connection, the tree, an asset's Source, each of the nine routes from the editor, a PUT, `/cancel` and a streaming key refused before anything is sent, a sequence the buffer reached after the session connected, the overview and health.

`tests/live/mtconnect-mcp-read.ts` drives Studio's MCP endpoint against the same agent.
It checks that `run_mtconnect_read` reads `/probe`, `/current`, `/sample?count=5`, `/assets` and `/asset/TOOL-1722` with no answer naming the adapter, that a PUT, a POST, `/cancel`, a streaming key and two request lines are refused with nothing sent, and that the device model and the assets read the same after the run as before.

`tests/live/mtconnect-evidence.ts` takes the captures under `tests/fixtures/mtconnect/` again from a running agent.
The tests also replay captures of the MTConnect Institute's public demo agent at 2.8.0.3.

## Security notes

The package dials every socket through the egress service Studio passes on each call, and a call without it dials nothing (`src/egress.ts`).
A refusal from that service reaches Studio unchanged.
With `DB_HTTP_BLOCK_PRIVATE_HOSTS` on, that service refuses loopback, private, unique-local and selected special-use addresses for every MTConnect connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off, and refuses a connection the flag covers through an SSH tunnel, because the package then dials the tunnel's local forward on loopback.
Whether or not the flag is on, the service refuses link-local addresses and AWS's IPv6 instance metadata address for every connection.
That flag is off by default.
See https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .

The transport uses no proxy variable and follows no redirect: a 3xx answer is refused.
