# Consul

`@libredb/provider-consul` reads and writes the key/value store of Consul and reads its catalog and its health checks, over the HTTP API of one agent, with one command line in the editor.
The package has been run against Consul 1.21.5, 2.0.4 and 2.1.1.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One agent, a server or a client, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `8500`. With an SSL mode it is the agent's HTTPS port, usually `8501`. |
| `password` | The SecretID of an ACL token. Empty where the agent asks for none. |
| `database` | The datacenter. Empty for the agent's own. |
| `allowInsecureAuth` | Sends the token without TLS to a host that is not this machine. |

One connection is one datacenter, which the agent at `host` reaches for it.
A request to another datacenter that ends with an error is told as one and not sent again; connect to an agent of that datacenter where this happens often.
Studio stays with that address and dials none that the catalog names.
An address has no path: a Consul that a proxy serves under one is not reached.
The token goes in a header, and without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for.
An agent with `verify_incoming` needs a client certificate, given under SSL / TLS.

## The token

| To do this | The token needs |
|---|---|
| list keys and read values | `key_prefix` `read` |
| list keys on an agent with `enable_key_list_policy` | `key_prefix` `list` |
| write or delete a key | `key_prefix` `write` |
| delete every key under a prefix | `write` for each of them |
| see services and their instances | `service_prefix` `read` and `node_prefix` `read` |
| see nodes and their checks | `node_prefix` `read` |
| see all figures of the overview | `operator` `read` as well |

A token that Consul does not know, or that has expired, opens no connection.
Consul leaves out of a list what a token may not read, and marks the answer; the result, the Keys panel and Test Connection then say that the list is not whole.
Without a token, on an agent that denies by default, Consul does not say whether it left something out, and the result says that.

Values are read with a `PUT` to `/v1/txn`, whose body holds only reads, since a transaction takes a key exactly as it is written.
So an agent whose `allow_write_http_from` leaves out Studio's address lets it list keys, and lets it neither read values nor write.

## What it supports

- The tree: services, with their instances as rows, and nodes, at most 10,000 of each.
- The Keys panel, one level at a time, with `/` between the levels.
- A source: of a key its value and its entry; of a node its facts, its services and its checks.
  The settings of a service's proxy are not shown.
- "Load more" goes on where the result stopped, and Cancel ends a read.
- Health, and an overview with the leader, the servers, the nodes, the service instances and the critical checks.
- Test Connection tells of a version that was not tried, a datacenter without a leader, values that cannot be read, a missing token, and lists that are not whole.

Agent mode and MCP are closed.

## The commands

The editor takes one command line at a time.
The words of `kv` and `catalog` are those of the `consul` command, with or without `consul` in front; those of `health` are the names of the HTTP API.

| Command | What it answers |
|---|---|
| `kv get [-base64] [-stale] <key>` | one key with its value |
| `kv get -recurse [-base64] [-stale] [<prefix>]` | every key that begins with the prefix, with its value |
| `kv get -keys [-separator=<text>] [-stale] [<prefix>]` | names alone, up to the next `/`; whole names with `-separator=` |
| `kv put [-cas -modify-index=<n>] [-flags=<n>] [-base64] <key> <data>` | whether the key was made, its flags and its index |
| `kv delete [-cas -modify-index=<n>] <key>` | whether the key was there |
| `kv delete -recurse <prefix>` | that the keys were deleted |
| `catalog datacenters` | the datacenters |
| `catalog nodes [-stale]` | the nodes |
| `catalog services [-stale]` | the services with their tags |
| `health service [-stale] <name>` | the instances of a service, each with its state |
| `health checks [-stale] <service>` | the checks of a service |
| `health node [-stale] <name>` | the checks of a node |
| `health state [-stale] <any, passing, warning or critical>` | the checks in a state |

```
kv get app/config
kv get -recurse app/
kv put app/config '{"limit": 10}'
kv put -cas -modify-index=42 app/config '{"limit": 20}'
kv delete -recurse app/old/
health service web
```

Each line is a command of its own.

- Flags stand before the key.
  Behind it, a text that is written as a flag stands between single quotes.
- A word with a quote in it stands between single quotes as a whole: `'{"a":1}'`.
  A shell would take the quotes of `{"a":1}` away, so that is refused.
  A single quote between them is written `'\''`, as in `'it'\''s'`.
- Data that begins with `@`, and the data `-`, name a file or standard input for the `consul` command and are refused.
  `-base64` writes such a text.
- A number with a `0` in front is refused, since the `consul` command reads `010` as 8.
- The `consul` command leaves out a `/` in front of a key, and here it is a part of the key.
  Where such a key is not there, `kv get` and `kv delete` say so.
- A line break inside quotes is stored as the editor hands it on.
  Where its bytes matter, write the data with `-base64`.
- A service is found by its name in either case of its letters.
- `-detailed` and `-tags` are taken and change nothing: the columns are always there.

Not offered: locks and sessions, `kv export` and `kv import`, `watch`, `event`, `exec` and `monitor`, changes to the catalog, ACLs, intentions, configuration entries, snapshots, prepared queries, `-filter` and `-near`, namespaces and partitions.
Each is refused before anything is sent.

## Prefixes

A prefix is the beginning of a name and not a folder.
`kv get -recurse app` reads `app/x` and also `apple`; write `app/` for the keys below `app`.
`kv delete -recurse app` deletes every key that begins with `app`, so `apple` too.
Studio asks for that prefix to be typed before it deletes, and an empty prefix is refused.
So is one that begins with `/`: the `consul` command leaves that `/` out, and here it would be a part of the prefix.
Consul does not say how many keys were deleted.

## Writes

- `kv put` and `kv delete` ask for confirmation in Studio, except a `kv put` with `-cas -modify-index=0`, which replaces nothing.
  A read-only connection refuses them before a request exists.
- `kv put` replaces the value and the flags of a key.
  Without `-flags` they become 0, as with the `consul` command, and the result says so where they were another number.
- With `-cas -modify-index=<n>` a write is carried out only while the key still has that `modifyIndex`; `0` stands for a key that does not exist.
- `kv delete -recurse` deletes all keys in one step, or none where the token may not write one of them.
- No request is sent a second time.
  One that ends without an answer says that it may have been carried out, and so does one that is answered in other words than Consul's, as by a proxy.
- Cancel does not take back a write that is out.
  The run waits up to 5 seconds for its answer and says whether it was carried out, was refused, or that this is not known.
  A write that is stopped before it was sent, also while its connection is still being made, is not sent and says that nothing was written.
  The same holds where the session is closed before that.
- The server bounds one write with `txn_max_req_len` and `kv_max_value_size`, 512 KiB unless they were changed.
  The value travels as base64, so about 393,000 bytes of data fit.

## What the values mean

- `encoding` is `utf8` for a text, `empty` for no bytes, and `base64` for bytes that are no text or were asked for with `-base64`.
- `not readable` stands for a key whose value cannot be shown: the token may not read it, it is larger than one answer may be, its name is no text, or it holds the token of the connection.
  The result says which of these it was.
- `flags` is a number up to 2^64-1.
  One that a JavaScript number cannot hold is shown as its digits.
- A value is cut at 256 KiB in the grid and at 1,000,000 characters in the source.
- The state of an instance is the worst of its checks, and `passing` where it has none.
- `address` is that of the instance, or of its node where the instance states none.

## Which server answers

A read asks the leader.
With `-stale` any server answers it, so it may be behind the leader, and the result says so.
A datacenter without a leader answers only reads with `-stale`; others end after some seconds.
A connection is opened with a read of this kind, so it opens without a leader too.
An agent can be set to answer reads of the catalog like that without being asked, with `discovery_max_stale`.

## Pages

Consul answers a list of names whole, whatever its length, so each page asks for the names again and goes on behind the last one shown.
A key that stays is neither left out nor shown twice while others write and delete.
Values are read for the page alone, at most 32 keys in one request.
Lists of the catalog and of the checks are one answer.

## Limits

- An answer may hold 32 MiB, 1,000,000 values and 32 levels.
  The answers to one run of the editor may hold 256 MiB together, and those to any other call 64 MiB.
  An answer that is refused as too large counts as 32 MiB.
- The editor's text may hold 1 MiB, and a key 4,096 bytes.
- A name that begins with `/`, has an empty part, `.` or `..` as a part, a control character, or a space at an end is not written here, and no prefix of this form is listed.
  Where such a key exists, `kv get` reads it and `kv delete` deletes it by its whole name.
  2.0.4 and 2.1.1 themselves refuse one that begins with `/`, has `..` as a part, or has a space at an end; 1.21.5 takes it.
- Consul answers no address with a character such as a no-break space or a mark of direction in it.
  A service or a node with such a name is listed and cannot be opened, and no prefix of this form is listed.
- A key whose name is no text is listed with another character in the place of its bytes, and is not read.
- 1.21.5 lists no prefix with other characters than letters, digits and `, _ . / - ? & =`.
- A request may take 30 seconds, or less where the connection's statement timeout says so, and Health 5.
  4 are open at once.
- For "Load more" a connection holds the last page of 4 results at most, and 8 MiB of memory.
- The nodes and the service instances of the overview are those of the agent's own datacenter, and are left out for another one.

## Measured against live servers

`bun run live:consul` starts the images the manifest names as tested, one after the other, and checks the built bundle on them under Bun and under Node.js.
Its servers: one with TLS and tokens, one without tokens that asks for a client certificate and takes writes from elsewhere alone, and with `--clusters` two datacenters, and three servers of which two are stopped and started again.
Its `--capture` option writes the answers the tests replay, and `--large` adds a level of 400,000 keys.

- Every key has the same value and the same indexes before and after all reads and after every write that a read-only connection refused.
- Of the writes that were stopped 20 times in each of four orders, with 20 ms each way, every one was told as it was on the server, and none that was stopped in its TLS handshake arrived.
- 20 writes whose connection was cut were each sent once and told as possibly carried out.
- A page of 200 keys of a level of 400,000 took 118 to 165 ms, and 500 of their values 115 to 149 ms, on 2.1.1.

Not run: Consul Enterprise, a hosted Consul, a client agent, and a proxy in front of an agent.
`discovery_max_stale` is described after Consul's documentation.

## Security notes

- The commands and the requests are two closed tables, each of which says what writes; what is in neither is not sent.
- The token is sent in its header alone, never in an address, and a redirect is not followed.
- An answer that repeats the token is not shown, if the token has 16 characters or more: ordinary values would hold a shorter one by chance.
  A key is left out alone; one service, tag or check that holds it ends the whole list it is in.
- With an SSL mode nothing is sent in the clear, also where the agent speaks no TLS.
