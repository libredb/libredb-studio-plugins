# Apache Pulsar

`@libredb/provider-pulsar` reads what the persistent topics of an Apache Pulsar cluster store, and how far their subscriptions have come, over the admin REST API.
It only reads: every request it can send is a GET or a HEAD of one closed list, `src/requests.ts`.
It publishes nothing, acknowledges nothing and creates no subscription.
It has been run against Pulsar 4.0.15, 4.2.6 and 5.0.2, and every statement here about the server was measured on these three unless it names another set.

A read still has one effect that matters: the server opens the topic, and by the topic's settings it may then delete something.
The section "What opening a topic does" says when, and what the package does about it.

## Connection fields

| Key | What it does |
|---|---|
| `host` | A Pulsar proxy, or the broker where there is one alone. A pasted `https://` address without a path is taken too. |
| `port` | Default `8080`, the port of the web service. The ports 6650 and 6651 speak the binary protocol, which the package does not. |
| `user` | Only for basic authentication. |
| `password` | A JSON Web Token where `user` is empty, otherwise the user's password. |
| `database` | The tenant, for a role that may not list the tenants. |
| `schema` | The namespace, without its tenant, for a role with rights in one namespace alone. |
| `allowInsecureAuth` | Sends the sign-in without TLS to a host that is not this machine. |

A list of namespaces and a TLS server name are refused.
A client certificate of the SSL settings can be the sign-in, where the server takes certificates.
OAuth 2 is not supported: paste a token.

With several brokers, connect to the proxy.
A broker answers for the topics it serves and sends a client to another broker for the rest, and the package does not follow it there, since the sign-in goes to the address of the connection alone.
The refusal says so, and names the other cause of a redirect, an address that takes TLS alone.
Through the proxy every topic is read.

## What opening a topic does

A topic that no client uses is closed.
A request for its messages opens it, as a consumer or a producer would, and from then on the server applies the topic's settings to it.
This was measured with pairs of the same topic, one read once and one left alone; the one left alone kept everything in every case.

| Settings of the topic | After one read |
|---|---|
| Retention 0, the default, and every subscription has read everything | Every message is deleted, sometimes before the read is answered |
| Retention 0 and no subscription | The topic and its messages are deleted |
| The same, where the inactive topic policy keeps a topic that is not in use | The topic stays, and its messages are deleted |
| Retention 0 and a subscription that has read nothing | Everything stays |
| Retention for a time | Everything stays until that time is over |
| Retention without a limit in time and size | Everything stays |
| Retention without a limit, and a time to live, an expiry of subscriptions or a backlog quota that evicts | The messages stay; the server may move or remove a subscription |

What happens to a subscription in the last row was measured on 4.0.15 and 5.0.2.
With the settings a server comes with, a topic without a subscription was gone 109 to 112 seconds after the read, measured on 4.0.15 and 5.0.2.

So the package asks for the settings before it opens anything:

- It reads where they keep everything: retention is without a limit in time and in size, and where the topic has a subscription there is no time to live, no expiry of subscriptions and no quota that evicts.
- A topic can have global policies beside its own, which `pulsar-admin topicPolicies` sets with `--global`.
  The server's answer for the settings that apply leaves them out, so the package asks for them as well, and reads where both keep everything.
  The source shows them as `globalPolicies`.
  The server does not say which of the two is in force, so a topic whose own policy keeps everything under a global one that does not is refused as well, although nothing would be deleted.
- Where the server gives no settings of a topic they are not known, and a read needs `mayOpen`.
  That is so with `topicLevelPoliciesEnabled=false`, and for a name with two numbers of partitions behind each other.
- Otherwise it refuses, and nothing was opened.
  To read all the same, add `"mayOpen": true` to the request.
  That may delete messages, subscriptions or the topic itself where the server's settings do not keep them, so Studio asks before it runs such a request.
- A topic that a client uses is open already, and a read changes nothing there. No request tells whether it is, so the same rule holds for it.
- A connection set to read-only does not take `mayOpen`, so it reads only topics whose settings keep everything.
  Choose Read-only in the connection's dialog where no read may lead to a deletion.
  The one case it does not cover is at the end of this section.
- Each page of a result asks again, since the settings may have changed.

The tree, a topic's description and source, health, the overview and Test Connection open nothing.

What stays behind after a read that keeps everything is one more empty ledger in the topic's metadata, as after the visit of any client.
Where a namespace states no expiry of subscriptions, the broker's own default applies, and only a superuser may ask for it.
For a superuser it counts like the other settings, as the broker that answers states it.
For any other role the read goes on, and the source says that this default could not be read.
Where an operator has set one, such a read may let the server remove a subscription that has been unused for that long, also on a read-only connection.

## The rights of the role

| Right | What it is enough for |
|---|---|
| `consume` on the topic | its messages, subscriptions, storage and schema, when it is named in the request |
| `consume` on the namespace | the list of its topics, and all of the above |
| `produce` on the namespace | the list of its topics and what a source shows but the settings, and no messages |
| Tenant administrator | the settings of topics, and the list of the tenant's namespaces |
| Superuser | the list of tenants, the overview, the server's version and the broker's default for the expiry of subscriptions |

The settings are shown to a tenant administrator, and to a superuser.
A role with `consume` alone reads messages with `"mayOpen": true` in each request, on a connection that may write.
To read on a read-only connection, use the role of a tenant administrator.
Test Connection names what the role may not read, and which field to fill in.

## What it supports

- The tree: tenants, namespaces, and in them topics, partitioned topics and scalable topics.
- A source: the ledgers of a topic, the names of its subscriptions, its settings with whether a read is safe, and its schema.
- The editor: one JSON read request, below.
- Health, and an overview with the numbers of clusters, tenants and brokers, for a superuser.
- Cancel stops a read and everything it still asks for.

The tree shows no number of messages and no size, since only an open topic knows them.
A click on a topic reads its last 50 messages, and the menu of a topic also lists its subscriptions.
A partitioned topic is read one partition at a time, and a click reads partition 0.
Agent mode and MCP are closed: a row is a stored message with every byte it holds, and no reduced form of it has been reviewed.

## The read request

```json
{ "messages": { "topic": "acme/shop/orders", "from": "last", "limit": 50 } }
```

| Operation | Members | A row is |
|---|---|---|
| `messages` | `topic`, `partition`, `from`, `limit`, `mayOpen` | a message |
| `subscriptions` | `topic`, `partition`, `mayOpen` | a subscription with how far it is |

A request has one operation, and only `topic` is needed.
`topic` is `tenant/namespace/topic`, with or without `persistent://` before it.
`partition` is the number of one partition, and a topic that has partitions needs it.
`from` is `"first"`, `"last"`, `{"id": "49:201"}` or `{"time": "2026-12-01T00:00:00Z"}`; an id is what the column `id` shows, and that message is part of the result.
`limit` is 1 to 10,000 rows of the whole result; without it, the pages of Studio are the only limit.
With `"last"` it is at most 1,000, and 50 where none is given.

## What the values mean

- `id` is the ledger, the entry and, in a batch, the place in it. Every digit is kept.
- `value` is the text where the bytes are UTF-8 and base64 where they are not, and `encoding` says which. A value longer than 256 KiB is cut there at a whole character, and `size` is always the whole size.
- `key` is the key, and `key_encoding` is `base64` for a key of bytes.
- `published` is the time the message was published, one for a whole batch, and `event_time` the time the sender gave it.
- `sequence` is the number the producer gave the message, and is empty in a batch, though each of its messages has one.
- The ordering key of a message is not shown, and nothing in its row says that it has one.
- `state` says what a row is or lacks: `encrypted`, `chunk 1 of 4, 3500 bytes in all`, `transaction open`, `transaction aborted`, `properties too long to read`, `event time not readable` for one past the year 9999, `key cut at 1,024 characters`, `not answered by the server`, `withheld: holds the sign-in of this connection`. It is empty for an ordinary message.
- `waiting_entries` of a subscription counts stored entries, and a batch is one entry.

Messages compressed with LZ4, ZLIB, ZSTD or Snappy are read.
On 4.0.15 a message that was both compressed and sent in chunks is shown by its place alone, with one row for each chunk.
A value written with an Avro or Protobuf schema is shown as its bytes in base64; the schema stands in the source.

A message that was stored outside a batch has its key and properties in the headers of the answer, with two consequences:

- A character that Latin-1 does not have arrives as a space. A notice says so where a key or a property holds a space. At the start or the end of a key it is missing altogether, which nothing in the answer tells.
- A key is read up to 1,024 characters, and longer properties are left out. The row's `state` says so.

In a batch neither is the case.

## Reading while others write

A read of messages ends at the last message the topic had when the read began.
Each page goes on behind the last message read, so a message that stays in the topic is neither missed nor told twice, also where a page begins or ends inside a batch and where the topic is closed and opened between two pages.
A notice says where the server deleted messages during the read.

"Load more" goes on from what the session holds, for the four newest results.
A page that is no longer held is refused, and the request has to be run again.

## Limits

- Each stored entry is a request of its own, 8 at once. Where the sender uses batches, an entry holds many messages.
- `"last"` with a `limit` of 1,000 took 11 seconds for messages stored one by one, over a connection with 20 ms each way.
- 8 MiB of an entry are kept.
  Of a larger batch only the messages these hold are read, a notice says so, and the result states no number of rows.
- One page reads at most 64 MiB of messages. It ends early then, and a notice says how to go on.
- An entry has 10 seconds, so that one message that is not answered does not end the page. It is shown by its place alone, as one the server fails to answer is, and the ninth of a page ends the read.
- Every other request has 30 seconds or the statement timeout of the connection, whichever is shorter, health and Test Connection 5.
- The tree lists the first 10,000 topics of a kind by name; a source names 256 partitions, 256 ledgers of each and 256 subscriptions.
- A topic with more than 256 partitions has the storage of the first 256 in its source, and the subscriptions of all of them.
- One list may take 32 MiB.

Not read:

- the messages of scalable topics, which Pulsar 5.0 has: they are listed and nothing more;
- non-persistent topics, which store nothing;
- a topic whose name holds a slash, a semicolon or a control character, which the admin API cannot be asked for;
- the schema of a topic with some names that hold a percent sign, which the source then says.

## Measured against a live server

`bun run live:pulsar` starts each release the manifest names as tested, once alone with every form of sign-in and once as two brokers with a proxy, and checks the built bundle under Bun and under Node.js.
It makes two topics for each row of the table above, reads one and leaves the other alone, watches what becomes of their messages, pages beside a writer while the topic is closed again and again, stops reads at different moments over a connection with 20 ms each way, and compares the topics before and after.
Its `--capture` option writes the answers the tests replay.
Not measured: hosted services, a cluster with offloaded ledgers or geo-replication, Kerberos, Athenz and OpenID Connect.

## Security notes

- The sign-in goes to the address of the connection alone.
- A row, a name or a source that holds it is not shown, if it has 16 characters or more: ordinary messages would hold a shorter one by chance.
- It goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
- A row is what a client stored, so a secret written into a message is shown to everyone who may use the connection.
- To learn that default the package asks a broker for its settings, which hold what the broker itself signs in with.
  It takes the one number and nothing else of the answer.
- The server's own words are not shown, since they can hold names and addresses.
- Test Connection says where the server took the connection without a sign-in.
