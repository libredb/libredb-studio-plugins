# Apache ActiveMQ Classic, and what both brokers share

`@libredb/provider-activemq` looks at the queues of two brokers: Apache Artemis, the engine `artemis`, and Apache ActiveMQ Classic, the engine `activemq`.
It asks the management bridge of the broker's web console, Jolokia, and takes, sends, moves and removes no message itself.
What a look makes ActiveMQ Classic do with messages whose time is over stands under [What a browse does](#what-a-browse-does).
This document holds what is the same for both and what is Classic's own; [artemis.md](artemis.md) adds what is Artemis's own.
The package has been run against Apache Artemis 2.44.0 and 2.58.0 and against ActiveMQ Classic 5.19.13 and 6.4.1, each as one broker, and what this document says of a broker was measured there.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The broker's web console, or the gateway in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `8161`, the port of the web console. The port messages travel on, such as 61616, is another one. |
| `user`, `password` | A user of the web console. Both are needed. |
| `apiPath` | "Bridge path": where the bridge answers, without it `/console/jolokia` on Artemis and `/api/jolokia` on Classic. Behind a gateway it is the whole path, such as `/mq/console/jolokia`. |
| `origin` | "Origin": the web address the broker expects its requests from, without it `http://localhost:8161`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

The password crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.

### Origin

A broker whose list of origins holds `<strict-checking/>` takes a request of the bridge only with an `Origin` of that list.
Classic has its list in `conf/jolokia-access.xml`, and that of 6.4.1 allows `http://localhost:8161`.
The package sends the one origin that is configured and never tries another.
Where the broker does not take it, the failure says so and names the file.

### Classic in a container or on another machine

The web server of Classic answers its own machine alone as it comes.
Its list of addresses is `InetAccessHandler` in `conf/jetty/jetty-security.xml`, and in `conf/jetty.xml` in 5.19.
Add the address Studio connects from, or use an SSH tunnel to the broker's machine, through which Studio arrives as that machine itself.
A container that publishes its port is asked from the address of its network, not from its own.

### Users

A user of the web console of Classic is one of the group `admins` in `conf/groups.properties`, and in 5.19 one with the role `admin` in `conf/jetty-realm.properties`.
The file `conf/jolokia-access.xml` decides what the bridge does for every user.
That of 6.4.1 refuses each operation that changes something; compare the file of an older broker with it.

## Commands

The editor takes one command at a time.
Blank lines and lines that begin with `#` may stand above it.

| Command | What it shows |
|---|---|
| `browse <queue> [limit <n>] [where <filter>]` | The first messages of a queue: 50 without a limit, at most 1,000 on Artemis and 400 on Classic. |
| `message <queue> <id>` | One message by its id, on Classic. |
| `queues` | The queues with their figures. |
| `addresses` | The addresses, on Artemis. |
| `topics`, `subscriptions` | The topics and the durable subscriptions, on Classic. |
| `consumers [<queue>]` | Who reads, from one queue or from all. |
| `connections` | The clients that are connected. |

A name with a blank stands in double quotes, written as in JSON: `browse "my queue"`.
`limit` comes before `where`, and all that follows `where` is the filter.

A filter is a selector of JMS over the headers and the properties of a message, such as `region = 'eu' AND total > 10`.
On Classic the headers are `JMSPriority`, `JMSTimestamp`, `JMSType` and the others of JMS; on Artemis they are `AMQPriority`, `AMQTimestamp`, `AMQUserID` and the others of its own.
`XPATH` and `XQUERY` are refused before anything is sent, and so is a comment.

## What a browse does

A browse begins at the head of the queue, where the oldest message is that is delivered next.
It has no next page: a queue moves while it is looked at, so a second look would begin somewhere else.
Raise `limit`, or pick messages with `where`.

A browse takes no message, and a consumer gets the same messages in the same order afterwards.
There is one thing it sets off on Classic: the broker looks through the messages for it, and takes those out whose time is over, as it does for a consumer.
Persistent ones go to its dead letter queue then, `ActiveMQ.DLQ` as the broker comes.
The result says how many were taken out while it ran.

A browse costs the broker memory and time.
A cancel ends the wait; the broker finishes the look it has begun.

## The columns of a message

| Column | What it is |
|---|---|
| `position` | The place in this result, from 1. |
| `id` | The broker's number of the message on Artemis, the JMS id on Classic. |
| `time`, `expires` | When it was sent and when its time is over, in UTC; empty where there is none. |
| `type` | `text`, `bytes`, `map`, `object`, `stream` or `message`, where the broker tells it. |
| `body`, `body_form` | The body, and the form it is shown in. |
| `body_bytes` | The length of the whole body, where the broker tells it. |
| `properties` | The properties of the application as one JSON text, in the order of their names; on Artemis with the broker's own, such as `_AMQ_ROUTING_TYPE`, among them. |
| `priority`, `persistent`, `redelivered` | As the broker has them. |
| `correlation_id`, `reply_to`, `jms_type`, `group_id`, `user_id` | The headers of these names. |
| `size`, `protocol` | On Artemis: the message's size in the store, and the protocol it came over. |
| `original_destination` | On Classic: where a message of a dead letter queue was first sent. |

A whole number that a double would round is shown as text with all its digits.

`body_form` is one of these:

- `text`: the text of the message.
- `bytes as text`: bytes that are UTF-8.
- `bytes`: other bytes, in hexadecimal digits.
- `bytes, as the broker holds them`: a map, an object or a stream on Artemis, which answers them in the encoding it stores.
- `map`: a map on Classic, as the broker writes it.
- `large, not shown by the broker`: a large message of Artemis.
- `not shown by the broker`: an object, a stream or a message without a body on Classic, and a message that came without its content.

## What is not shown

The result says each of these where it is so, with the number of messages.

- Classic shows a browse the first 400 messages of a queue, unless `maxBrowsePageSize` in its policy says otherwise, and a filter looks at those alone.
- Classic shows the first bytes of a byte message: in a browse one more than `limit` says and at most 255, and 255 with `message`.

Classic keeps queues under one name for its management where their names differ only in signs such as `:` and `,`.
One of them can be looked at then, and the other is refused with a sentence that names both.

## What else it supports

- The tree: queues and addresses on Artemis; queues, topics and durable subscriptions on Classic.
  A paused queue is marked, the queues Artemis keeps for itself are left out, and so are the topics Classic reports about itself on.
  A subscription is named by its client and its own name, with a slash between them.
- A click on a queue opens `browse` with a limit of 50, and "List Consumers" in its menu opens `consumers`.
- An address, a topic and a subscription open as a document: the settings, queues and diverts of an address, and the figures of the other two.
- Health, and an overview of the broker: its version, how long it runs, connections, messages, memory and storage.
- Cancel.

Agent mode and MCP are closed, and there is no editing of any kind.

## Limits

- A command may hold 16,384 bytes, a filter 8,192 characters, a name 4,096 and an id 1,024.
- An answer may hold 32 MiB and 1,000,000 values.
- A list shows 10,000 queues, addresses, topics or subscriptions, and 1,000 consumers or connections.
- A request may take 30 seconds, less where the connection's statement timeout says so, and 4 are open at once.
- A message of the broker is shown to its first 2,000 characters.

## A refused password

A broker may count wrong passwords by the address they come from, and Studio is one address for all its users.
So a password that was refused is not sent again for ten minutes, and for three times as long after each further refusal, up to a day.
Another password, user, address or path is sent at once.
Requests that go out together send a password once to learn whether it is taken, unless the broker took it in the last ten seconds.
A request of an open connection waits a second for that at most, and so does a new connection while another request than an opening is out.
Until then Studio's own checks of the connection are answered without a request.

## Measured against live brokers

`bun run live:activemq` starts the images of the four versions, one after the other, on a network that reaches nothing outside.
It fills them, checks the built bundle under Bun and under Node.js, and writes the answers the tests replay with `--capture`.
Every request goes through a recorder that reads it with a reader of its own, and the check fails at one that is not in the package's table of requests.
It compares the figures of a queue that was looked at with those of a twin that was not, and what a consumer then gets from both.
Not measured: a cluster of several active brokers, and products built from either broker.

## Security notes

- The password is sent with every request, so it needs TLS.
- The password and its Basic form are kept out of everything that is shown: an answer that repeats one is refused.
  A password is looked for in answers from 12 characters on, because a shorter word may stand in any message; in a refusal of the broker it is always taken out.
- A redirect is refused, so a request goes to the configured host alone.
- Every request is one of a closed table of 23, each of which reads, and a name a person writes is checked and quoted before it stands in one.
- A message is shown as it is, and can hold personal data.
