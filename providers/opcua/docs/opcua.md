# OPC UA

`@libredb/provider-opcua` connects LibreDB Studio to one OPC UA server over `opc.tcp`, and only reads its address space.
The client is the `node-opcua-client` library, bundled into a chunk of its own that loads on the first session (`src/wire.ts`), and every socket it opens is opened by the package's own transport (`src/transport.ts`).

The package serves one engine, `opcua`.
It has no object tree: the Keys panel walks the address space one level at a time from the Objects folder (`src/key-scan.ts`).

## Connection fields

The manifest's connection group holds five fields the dialog shows.

- Endpoint URL, `host`: the whole endpoint, `opc.tcp://host:port/path`, port 4840 by default (`connection.hostEndpoint`).
  It is dialled exactly as typed and never replaced by what the server advertises (`readEndpointUrl` in `src/security.ts`).
  Another scheme, a port outside 1 to 65,535, a credential, a query, a fragment, a character outside printable ASCII, a host name outside ASCII, a percent escape and a numeric label such as `127.1` are refused.
- Username, `user`, and Password, `password`: a UserName identity.
  Empty, the session is anonymous.
  A password with no user is refused.
- Security mode, `securityMode`: `None`, `Sign` or `SignAndEncrypt`; empty is `SignAndEncrypt`.
- Server certificate, `serverCertificateThumbprint`: the SHA-256 thumbprint the server's certificate must present, 64 hexadecimal characters, colons and spaces ignored. A certificate that does not match is refused before any session. A thumbprint with mode `None` is refused, because a None channel authenticates nobody.

Three more fields have no dialog, so the manifest's `declaredFields` give them no control:

- `securityPolicyUri`: the security policy to dial.
  Without it, a secured mode dials the strongest policy the server offers in the package's order, `Aes256_Sha256_RsaPss`, then `Basic256Sha256`, then `Aes128_Sha256_RsaOaep` (`OPCUA_SECURED_POLICY_PREFERENCE` in `src/constants.ts`).
  A deprecated policy, or one outside that table, is dialled only when this field names it.
  The elliptic-curve policies `ECC_nistP256`, `ECC_nistP256_AesGcm` and `ECC_nistP256_ChaChaPoly` are three of those, and the library's authors call them experimental and not for production.
- `clientCertificatePath` and `clientPrivateKeyPath`: a client certificate and its key on Studio's host, the manifest's `hostPathFields`.
  Each must be a non-empty regular file, refused by field and naming no path otherwise (`requireIdentityFiles` in `src/library.ts`).

Security mode, Server certificate and these three are OPC UA fields only: a seeded connection of another engine that carries one is refused with the manifest's `seedOnly` sentence.

The server's certificate is checked against this installation's trust list before a secured dial, so an untrusted server is refused with `BadCertificateUntrusted` until an administrator trusts it.
There is no trust on first use.
A critical extension the OPC UA library does not process, such as name constraints, refuses a certificate even when it is trusted, as RFC 5280 section 4.2 asks: `BadCertificateInvalid` where the server's own certificate carries it, `BadSecurityChecksFailed` where the certificate of a CA above it does.
Such a server opens once that certificate is issued again without the extension, and trusted where it is new to the trust list.
The client's own key pair and trust list live in the state directory the manifest states: `opcua-pki` under Studio's data directory, or the absolute directory `LIBREDB_OPCUA_PKI_ROOT` names (`runtime.stateDirectory`, `src/pki.ts`).
Studio's own copy and an installed one use the same directory, so the key and the trust list stay when the version changes.
An open given no state directory is refused.

No TLS mode is offered: the security mode is OPC UA's own channel security.
An SSH tunnel is offered; the package dials the endpoint URL Studio hands it at the tunnel's local end.

## What it supports

- The console takes one JSON read request (`src/read-request.ts`):
  - `{"read": ["ns=3;s=SlowUInt1", ...]}` answers one row per node with its value, status code and source timestamp, at most 200 nodes;
  - `{"history": "<node id>", "start": "...", "end": "...", "limit": n}` answers one node's raw history, one row per value, at most 10,000 values. `start`, `end` and `limit` are optional.
- A history read pages by the server's continuation points within one window, and its warning says how it ended: the window read to its end, the cap reached with more held, a node that keeps no history, or a stop after 300 requests or a run of empty pages (`src/history.ts`).
- The Keys panel: one Browse per level, `/` as separator, 200 keys a page by default and 1,000 at most. A node with children is a folder, and a Variable with children is both a key and a folder.
- A node's Source: one Read of its value and attributes, as JSON (`src/objects.ts`).
- Health: every figure reads unknown and the session list is empty, since a server reports none of them.
- The overview panel: the server's version, uptime and start time, from one Read of `Server.ServerStatus` (`i=2256`) (`src/overview.ts`).
- Agent mode and MCP's `run_opcua_read`, through the request language `opcuaread` (`src/agent-statement.ts`, `src/agent-read.ts`).
  A request is a value read or a history read as the console writes it, or `{"browse": "<node id>"}` for one level of children.
  Each value is answered with its node's engineering units and EU range, or a note that it publishes none.

A call with under a second left sends nothing, and the deadline is answered in whole seconds (`src/time.ts`).

## What it refuses

The package writes nothing.
Its client holds eight services, GetEndpoints, CreateSession, ActivateSession, Browse, BrowseNext, Read, HistoryRead and CloseSession, and nothing that writes, calls a method or subscribes (`src/client.ts`).
`src/library.ts` is the only module that imports the library, which `tests/unit/seam-guard.test.ts` holds.
Cancel, transactions and maintenance are not offered, and table DDL is refused.

The console refuses an unknown key, a node id the grammar refuses, a history window whose end is before its start, more than 200 nodes in one read and a history limit past 10,000.
The Keys panel refuses a cursor it did not write and a request for the whole address space rather than one level.

A password is refused when it would cross the network with nothing encrypting it: on `None` or `Sign` where the UserName token's effective policy is None (`src/security.ts`).
A connection to this machine (loopback), a connection through an SSH tunnel and a connection with no credential are exempt.
A session on `None` or `Sign` with a user reads its own channel's endpoints before ActivateSession, and is refused with no password sent where that answer does not list the endpoint dialled or states other token policies than the first answer did (`src/session.ts`).
A mode the server does not offer is refused, never weakened.

Every open is refused while `NODEOPCUA_CLIENT_FORCE_ENDPOINT_DISCOVERY` is set in Studio's environment, because the library would then fetch each server's certificate through a connection that bypasses the egress service (`src/connection-options.ts`).

## Agent mode and MCP

Agent mode and MCP's `run_opcua_read` refuse more than the console (`src/agent-roots.ts`, `src/agent-withheld.ts`):

- A connection is offered to the agent only with read roots, `agentReadRoots`, at most 32, declared on its seed entry; an agent-mode open without them is refused.
  A root is written with its namespace URI, and a root in namespace 0 is one of a fixed table of standard nodes.
- Every node id outside the roots answers exactly as a node the server does not hold, and nothing is sent for it.
- Inside a root, nodes whose type or data type holds sessions, security configuration, roles or PubSub keys, and nodes whose name names a credential, are pruned.
- A result past the row, byte or time budget is refused, never cut.
- The console, Source, the Keys panel, the overview and health are refused on an agent-mode session, each with its reason.

## Measured against a live server

The manifest's `compatibility` names Microsoft OPC PLC 2.15.10, image `mcr.microsoft.com/iotedge/opc-plc` at digest `sha256:28bbdaa2e8781fe3b8bda1bbd2d4ebe0ad5bcb1fbb83f69c74b8a92efa7fe75c`, which `tests/fixtures/docker/compose-service.yml` runs.

`tests/live/opcua-live.ts` drives a built Studio against that server.
It checks Test Connection on `None`, value reads, a history read to its end and each cap below what the node holds, a node that keeps no history, the Keys panel and its cursor, a node's Source and the overview.
It checks that a thumbprint that does not match on `Sign` is refused before any session, that `SignAndEncrypt` is answered `BadCertificateUntrusted` from a fresh trust list, that a closed port and a username the server does not take are answered without the credential, that a link-local endpoint is refused before any socket, and that the server's session count is the same after the run as before.
It does not cover a state directory Studio cannot create, which the package's tests hold.

`tests/live/opcua-secured-pairs.ts` opens a session through the package's own library bridge on every secured pair of mode and policy that server offers, `Sign` and `SignAndEncrypt` with each of `Basic256Sha256`, `Aes128_Sha256_RsaOaep` and `Aes256_Sha256_RsaPss`.
Each pair is refused as untrusted from an empty trust list, and reads the server's clock once the certificate is moved into `trusted/certs`.

`tests/live/opcua-mcp-read.ts` drives Studio's MCP endpoint against the same server.
It checks that `run_opcua_read` reads beneath the seed's read roots, answers a node id outside them as one the server does not hold, and refuses a write, a method call, a subscription, an index range and two reads in one request with nothing sent.

`tests/live/opcua-evidence.ts` takes the replayed captures under `tests/fixtures/opcua/` again from the fixture.

## Security notes

Every socket the library opens, the GetEndpoints dial and the session's dial alike, resolves its host through the egress service Studio passes on each call, and a call without it dials nothing (`src/egress.ts`, `src/transport.ts`).
A refusal from that service reaches Studio unchanged.
With `DB_HTTP_BLOCK_PRIVATE_HOSTS` on, that service refuses loopback, private and other non-public addresses for every OPC UA connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off.
Whether or not the flag is on, the service refuses link-local addresses and AWS's IPv6 instance metadata address for every connection.
Through an SSH tunnel that service checks only the tunnel's local forward; Studio refuses a far end written as a link-local address, AWS's IPv6 instance metadata address or an IPv6 address with a zone before it opens the tunnel, and a far end given as a name is not checked.

The read roots are checked against the package's grammar when the seed file loads (the engine's seed check, `src/functions.ts`) and again at every open.
Studio's security page says Studio takes `agentReadRoots` only from the operator's seed file, keeps them out of the connection list the browser receives, and refuses them on a connection a browser or a client supplies inline.

`securityPolicyUri`, `clientCertificatePath` and `clientPrivateKeyPath` have no dialog in the manifest.
Studio's security page says Studio takes them only from the operator's seed file or an embedder's own code, keeps them out of the connection list the browser receives, and refuses them by name on an OPC UA connection a browser or a client supplies inline.

Studio checks the client certificate and private key paths before the package's open, refusing by name, with its field, a path that is one of Studio's own storage or credential files or lies in a providers directory.
Studio also decides the state directory before the open, and refuses the default one, `opcua-pki` under its data directory, when it is such a path.
An absolute directory `LIBREDB_OPCUA_PKI_ROOT` names is the operator's own choice, and Studio does not check it; a relative one is refused by name.
The package reads the absolute paths Studio admitted.

See https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .
