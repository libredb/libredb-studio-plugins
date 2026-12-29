# RabbitMQ

`@libredb/provider-rabbitmq` connects LibreDB Studio to a RabbitMQ broker: the tree and the overview come from the management HTTP API, and a stream's messages are read over AMQP 0-9-1 by the package's own client (`src/amqp/`).
It has no run-time dependency, and its build writes one ES module, `dist/index.mjs`.

One request changes anything on the broker, and only on a connection that allows it: a peek at a classic or quorum queue, which hands its first messages out and puts them back, marked redelivered.
Nothing else writes: the package never removes a message from a queue, publishes, declares, binds, purges or deletes, and it has no maintenance operation, object edit or transaction.

## Connection fields

- Host (`host`): a host name, or a pasted `http://` or `https://` management address.
  A path goes in Path prefix, and an `amqp://` URL is not taken.
- Management port (`port`): the management API's port, 15672 by default.
- AMQP port (`amqpPort`): the port stream reads go to, 1 to 65535.
  Left empty, the connection browses only, and its open answers the manifest's one caution, `amqp-port-empty`.
- Path prefix (`apiPath`): the path the management API is served under, for `management.path_prefix` or a reverse proxy location.
  It starts with `/`, and takes no empty, `.` or `..` segment, no `%`, `?` or `#`, and no segment named `api`.
- Broker operations (`brokerOperations`): `off`, the default and what a connection saved without the field reads as, or `peek`, which lets the console peek at a queue's messages.
  The connection's read-only mode refuses a peek whatever this field says.
- Username (`user`) and Password (`password`): both required, since RabbitMQ checks them on the management API and on AMQP.
- Send the password without TLS (`allowInsecureAuth`): allows the password in clear text to a host that is not this machine.

The manifest refuses a Database, Namespaces and a TLS server name: virtual hosts are discovered, and a certificate that is checked is checked against Host.
It warns about the `guest` / `guest` pair, RabbitMQ's default administrator.

One TLS setting serves both endpoints: `disable` is `http` and `amqp`, and every other mode is `https` and `amqps` with the panel's mode, CA and client certificate, never retried without TLS.
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
An SSH tunnel is not offered: one tunnel carries one port, and the management API and AMQP use two.

Use a user tagged `management` with read permission on the streams it should read and no configure or write permission.
A read permission in RabbitMQ also grants a take and a purge, so no permission set is the boundary; Test Connection counts the classic or quorum queues the user can read, and such a queue's Source tab says so of that queue.

## What it supports

The manifest lists RabbitMQ 4.2.9, 4.3.6 and 4.4.1, each tested at a pinned image digest, and an open refuses a broker below 4.2.0, naming its version (`src/limits.ts`).

- The tree: virtual hosts as containers, and in each one Streams (readable, nine fixed columns), Queues (classic and quorum, detail and counts only) and Exchanges (detail and bindings, the default exchange shown as "(AMQP default)").
  Each folder is one page of at most 500 names.
  A queue's row shows its message count, ready and unacknowledged together, from the same page; a queue whose count the broker leaves out shows none, and a stream's row has none.
  The count is the broker's own and can lag: measured on 4.3.6, a quorum queue read 0 for about 4 seconds after messages were published to it.
- An object's Source tab: its arguments, bindings and policies, as JSON.
  A part is shown without indentation where indenting it would take more than 1,000,000 characters, and one longer than that is cut there.
  A queue's and a stream's begin with a Summary: messages ready and unacknowledged, consumers, the publish, deliver and acknowledge rates per second, and memory; for a queue also its message bytes and `consumer_capacity`, the share of the time it could hand a message to a consumer at once, from 0 to 1.
  A quorum queue's also holds `messages_dlx`, and `messages_delayed` where the broker counts it: measured, 4.3.6 and 4.4.1 do and 4.2.9 does not, and on 4.4.1 `messages` holds the delayed ones too.
  A figure the broker did not send is named in `not_published` and never shown as 0; with the broker's statistics off (`management_agent.disable_metrics_collector`) every figure is.
  The broker counts the three rates on AMQP 0-9-1 channels, which STOMP clients use too and AMQP 1.0, MQTT and stream clients do not, and not with `management.rates_mode = none`, so an absent rate does not mean no traffic.
  The figures can lag by up to about 10 seconds: measured, a quorum queue's count followed a publish by about 9 seconds here and by about 4 in the tree.
  The Consumers part names each consumer's user, connection, peer address and channel; with statistics off the broker sends no consumer list, and the part says so.
  A consumer inside the broker, such as a shovel's, has no peer address, and a channel of 0 is a client whose protocol has no channels, such as MQTT.
  RabbitMQ 4.2.9 and 4.3.6 do not say who an AMQP 1.0 consumer is, so its row has none of the four; 4.4.1 does.
- The console: one read request per run, a JSON object with the keys `vhost`, `stream`, `from` and `limit`, each written once (`src/request.ts`):

  ```json
  {"vhost": "/", "stream": "orders", "from": "last", "limit": 50}
  ```

  `from` is `"first"`, `"last"` (the default), `"next"`, `{"offset": n}`, `{"timestamp": "<ISO-8601 with a zone>"}` or `{"age": "<n><unit>"}`.
  `limit` is 1 to 500, 50 by default.
- The console also reads the broker itself, in a request with `read` (`src/broker-read.ts`), which needs no AMQP port and opens no AMQP connection:

  ```json
  {"read": "queues", "vhost": "staging", "name": "svc-09", "sort": "messages_ready", "limit": 100}
  ```

  | `read` | One row for each | What `name` is a part of | Order |
  | --- | --- | --- | --- |
  | `"queues"` | queue and stream | its name | `sort` |
  | `"exchanges"` | exchange | its name | name |
  | `"bindings"` | binding, with its routing key and arguments | its source or its destination | virtual host, source, destination |
  | `"policies"` | policy, with its pattern and definition | its name | virtual host, name |
  | `"consumers"` | consumer, with its user, connection and address | its queue | virtual host, queue |
  | `"connections"` | connection, with its user and address | its name | most channels first |
  | `"channels"` | channel, with its unacknowledged messages and prefetch | its name, `<connection> (<number>)` | most unacknowledged first |
  | `"nodes"` | node, with its memory, disk, alarms, file descriptors and partitions | not taken | name |

  Every key but `read` is optional: without `vhost` it reads every virtual host the user can list, and to a user with the `monitoring` tag the broker also shows the consumers, connections and channels of the others; `name` is matched as plain text, with the letters A to Z in either case; `limit` is 1 to 500, 100 by default.
  `"nodes"` takes no other key, and `sort` is for `"queues"` alone.
  When more rows match than the result holds, a warning says how many.
  A client chooses some of the texts, as an MQTT topic filter is a binding's routing key: a text cell that would read as JSON nested deeper than 64 levels is shown as base64, one longer than 65,536 characters is cut, and a warning counts each.
- The broker lists consumers, connections and channels whole only to a user with the `monitoring` or `administrator` tag.
  To any other user it lists that user's own and says nothing of the rest, so the result carries a warning; it refuses `"nodes"` to such a user, and the sentence names the tag.
- With the broker's statistics off, consumers and the channels of one virtual host are refused with a sentence that says so.
  The connections and channels of every virtual host are then empty whatever is open (`management_agent.disable_metrics_collector`), or rows without a figure in no meaningful order (`management.disable_stats`), and a warning says which; 4.2.9 refuses those channels too under the second setting.
  The connections of one virtual host are empty under the first setting and whole under the second.
  4.2.9 is the exception: under the first setting it still lists the connections of every virtual host, without a state.
- A row of `"consumers"` holds no consumer tag, as a queue's Consumers part does not: the client wrote it.
  4.2.9 and 4.3.6 send no user, connection or address for an AMQP 1.0 consumer, and do not show it to its own user without one of the two tags; every version leaves an AMQP 1.0 client out of `"channels"`: its connection and its consumers are listed.
  A connection the broker opened itself, a shovel's over AMQP 0-9-1, has the user `none` and no address.
- A row of `"queues"` holds the virtual host, name, type and state, its messages, ready and unacknowledged, its consumers and `consumer_capacity`, its message bytes, and the publish, deliver and acknowledge rates per second.
  It finds a queue past the 500 names of a folder's page.
  `sort` is `"name"` (the default), `"messages"`, `"messages_ready"` or `"messages_unacknowledged"`, the last three largest first.
  A figure the broker did not send is empty, never 0, and a warning names its column; a stream has no `consumer_capacity` and no message bytes.
  The broker has no figure of a queue just declared or on a node that is down, and it orders a queue with no count as if it held 0, so a limit can leave such a queue out.
  The figures are the broker's statistics and lag as a Summary's do.
  Measured on 4.3.6, the listing sorted by ready messages took 0.4 to 0.8 s over 10,000 queues and 1.1 to 2.7 s over 30,000.
- Where Broker operations is `peek`, the console shows the first messages of a classic or quorum queue (`src/peek.ts`), with no AMQP port:

  ```json
  {"vhost": "/", "queue": "orders.dlq", "peek": true, "limit": 10}
  ```

  `peek` is exactly `true`, `limit` is 1 to 32, 10 by default, and the user needs read permission on the queue.
  Studio asks before it runs one, in its general words for a statement that changes something.
  On a connection that does not allow a peek, it is refused in place of that question, where Studio tells the package's confirmation reader the connection (`src/confirmation.ts`); an older Studio asks first, and the peek is refused when it runs.
  The broker takes the messages, writes them and puts them back, so each is marked redelivered, and a consumer sees that mark.
  A consumer working on the queue meanwhile can get the messages behind them first.
  With no consumer the messages keep their order, but for a quorum queue peeked at twice at the same time.
  A peek also raises a message's `x-acquired-count` on a quorum queue, and restarts the time a queue with `x-expires` has left.
- A peeked row's columns are a stream row's, with `redelivered` in place of `offset` and four before `headers` that say why the message was dead-lettered, from its `x-death` header (`src/death.ts`).
  `death_reason` is the reason of its last death, such as `expired`, `rejected`, `maxlen` or `delivery_limit`; `death_queue` the queue it died in; `death_count` how often it died there for that reason.
  `first_died_at` is when it first died there for that reason, the one time the broker keeps: a message that died there again has a later death the broker gives no time for.
  They are empty for a message that was never dead-lettered, unless its publisher wrote an `x-death` header of its own.
  A body is kept up to 262,144 bytes, and the headers and the properties of a message up to 65,536 characters each.
  A body, an exchange, a routing key or a death's words that would read as JSON nested deeper than 64 levels is shown as base64, and a warning counts such cells.
  Headers arrive as JSON: bytes that are not UTF-8 are the broker's own text, `Not UTF-8, base64 is: ...`.
  A warning says how many messages are ready behind the last row; a message a consumer holds unacknowledged is not shown.
- A message row's columns are `offset`, `timestamp`, `exchange`, `routing_key`, `headers`, `properties`, `payload`, `payload_encoding` and `payload_bytes`.
  A body is kept up to 262,144 bytes, with `payload_bytes` its full size; a header table is shown to depth 8.
- A result is kept up to 8 MiB, one read transfers at most 64 MiB, and a read takes the call's time left, at most 30 s.
- A read that stops before its limit says why in one warning; no message within 1 s is said not to be proof of the stream's end.
- A message the broker cannot convert to AMQP 0-9-1 ends the read with 541 INTERNAL_ERROR, and the sentence names a request that steps past it.
  On 4.2.9 and 4.3.6 one with an AMQP 1.0 application property of type uuid is such a message.
  4.4.1 converts that one and every other of the seed, and the read goes on; measured, it still ends at a message whose AMQP 1.0 footer has a key that does not start with `x-`.
- 4.4.1 gives one answer for a queue, stream or exchange that is gone, a virtual host that is gone and a virtual host the user has no permissions on.
  4.2.9 and 4.3.6 give that answer for the last alone, and the sentence for it, where one object is read, names all three on every version.
  A `read` of one virtual host that the broker refuses names both causes, a missing one and missing permissions, on every version too.
  `consumers` is the exception: without permissions the broker can answer it with no row instead of a refusal (a user with the monitoring tag on every version, any user on 4.2.9).
- A running read can be cancelled; a stream read answers the rows read so far, and a read of the broker none.
  A cancel, the deadline or the end of the session does not cut a peek that was sent: it ends the wait, and the request runs on for its answer, up to 60 s from when it was sent.
- A session reads one stream at a time and the process at most four, with 16 waiting; the management API takes four requests a session and sixteen in all.
  Peeks are counted on their own, one a session and four in all, so one left to finish holds back other peeks alone.
- Monitoring: the overview, the sessions and the tables panel (`src/monitoring.ts`); health is one GET of the version.
  The overview shows the messages ready and unacknowledged, the publish, deliver and acknowledge rates, the queues and streams, and the alarm state.
  A user with the monitoring or the administrator tag also sees the connections, how many nodes run, with the name of one that does not, and the memory and the free disk of the node nearest to its limit.
  Memory is a warning from 80% of its limit and free disk below twice its limit; a node in alarm is shown before any other and is critical.
  The broker's totals may leave out what a stopped node holds: on a two-node 4.4.1 they no longer counted its classic queues.
  Any other user's totals are of the virtual hosts it has permissions on, and each says so.
  To the monitoring tag the totals count every virtual host, while Tables lists the queues of the ones that user has permissions on.
  A figure the broker did not send is left out, never 0: it sends no message totals before the first queue, no rate of an operation that never happened, and no rate at all with `management.rates_mode = none`.
  A node whose free disk the broker cannot measure answers 0 with no alarm (measured where `df` fails), so its disk is left out.
  With the broker's statistics off the overview says so, and the tables panel answers that sentence in place of a list.
  Sessions lists the client connections, the ones with the most channels first: name, client-provided name, user, virtual host, address, channels and the broker's state word.
  A `blocking` connection counts as active, since an AMQP 0-9-1 connection that has not published since an alarm began is in that state and a consumer in it goes on being delivered to; `blocked` alone waits.
  A new MQTT or stream client's connection has no state for about its first 5 seconds, and with the statistics off most have none.
  Such a row is not classified, and Studio then shows N/A on every summary card.
  Without one of the two tags the broker lists a user's own connections alone, so the panel names the tags instead.
  Tables lists the 100 queues and streams with the most messages ready, of one virtual host where a schema is asked for, with their messages and message bytes; the broker counts no bytes of a stream.
- Test Connection adds cautions, never errors (`src/access-check.ts`): an active resource alarm, a user with permissions on no virtual host, and how many classic or quorum queues the user can read, the last only on a broker with the `rabbitmq_stream_management` plugin.
  That last one is one sentence for the whole connection and names no queue; it says "at least" when a bound of the check left a queue unchecked, and a queue's own Access part names the queue.
  The AMQP port is checked on the first read, not by Test Connection.

### Agent mode and MCP

Agent mode and MCP's `run_rabbitmq_read` take the same read request, read by the package's reader (`src/language.ts`, `src/agent-statement.ts`).
Every answer is metadata only (`safeguards.metadataOnly`): each message answers its `offset` and `body_bytes`, so no body, header, property or routing key reaches a model (`src/agent-metadata-read.ts`).
A request whose limit passes the row budget Studio hands the package is refused before anything is sent, and an answer past the byte or time budget is refused rather than cut.
A request with `read`, `queue` or `peek` is refused there, as any other unknown key is, so no read of the broker itself and no message of a queue reaches a model.
On a session opened for agent mode, the editor's read and an object's Source are refused.

## What it refuses

- A password over no TLS to a host that is not this machine (a loopback address or `localhost`), unless Send the password without TLS is ticked; refused before any socket opens (`src/plaintext.ts`).
- Anything but a stream in a stream read: the management API's type check refuses it before any frame, and the consume always carries `x-stream-offset`, which the broker refuses with 406 on a classic or quorum queue.
- A read request with an unknown or repeated key, a `read` or `sort` that is none of the words above, a name outside 1 to 255 bytes, holding NUL, or equal to `.` or `..`, an offset past the signed 64-bit range, a timestamp without a zone or before 1970, and a limit outside 1 to 500.
- An estimating plan for the agent.
- A peek, before anything is sent, on a connection whose Broker operations is not `peek` or that is read-only (`src/peek-policy.ts`).
- A peek at a queue where putting a message back is not safe or not possible, by what the management API says of it, before any message is asked for: a stream, an exclusive queue, a queue of another type, a queue with a single active consumer, and a quorum queue with a delivery limit of 0, with a delayed retry that takes in every message put back, or without a majority of its members or a leader.
- A text that is not one request, such as two of them with a semicolon between, before anything is asked or sent.
- A peek at a quorum queue unless the feature flag `rabbitmq_4.4.0` is enabled, which needs every node on 4.4 or later.
  Before 4.4 one message with an AMQP 1.0 application property of type uuid makes each peek a failed delivery, and past its delivery limit the queue drops messages: measured on 4.2.9 and 4.3.6, at the 21st peek with the default limit.
- Every other write: the AMQP client has no encoder for `basic.get`, `basic.reject`, `basic.nack`, `basic.recover`, `basic.publish`, a client `basic.cancel`, or any queue, exchange, transaction or confirm method, and `isAllowedOutbound` re-reads every frame at the one socket write site (`src/amqp/codec.ts`); the management client sends GET and the one POST of a peek, to a closed route table with no administrator endpoint (`src/management/routes.ts`).

## Measured against a live server

The live checks run against brokers pinned by digest in `tests/helpers/rabbitmq-live.ts`: `rabbitmq:4.4.1-management`, `rabbitmq:4.3.6-management` and `rabbitmq:4.2.9-management`, seeded by `tests/live/rabbitmq-seed.ts`.

- `tests/live/rabbitmq-live.ts` drives a built Studio over its HTTP routes.
  It checks that the broker's digest is the one the manifest names as tested; Test Connection's queue caution, with and without the stream management plugin, and the `amqp-port-empty` caution; the tree, counts, each queue's message count, Source, the queue read and stream reads against the seed, poison streams ending with the 541 sentence, and on 4.4.1 read to their end; a cancelled read; the monitoring panels, as the administrator and as a user without its tag; health.
  It then checks that no classic or quorum queue's take counters moved while a control take moved its queue's by exactly one, and that no connection named LibreDB Studio is left 6 s after the run.
  When Studio runs with `DB_HTTP_BLOCK_PRIVATE_HOSTS=true`, it checks instead that Test Connection to the broker's private address is refused.
- `tests/live/rabbitmq-mcp-read.ts` drives Studio's MCP endpoint as `studio-reader`.
  It checks that the read tool is offered read-only; that a read answers only the metadata columns with the seed's offsets and body sizes; that a repeated and an unknown key are refused; that a classic queue is refused by the type check; and that no take counter moved.
  It also records that a read with `limit` 50 and `max_rows` 10 is answered with 10 rows, marked truncated, rather than refused.

## What a peek can still cost

A quorum queue counts a peek it could not finish as a failed delivery of each message handed out, and drops or dead-letters a message past its delivery limit, 20 by default.
Three causes are left:

- Studio's process ends, or the network to the management API drops, while a peek is running.
- The broker does not answer the peek within 60 s, when Studio cuts it.
- The queue holds a message the broker cannot convert to AMQP 0-9-1: on 4.4.1, one whose AMQP 1.0 footer has a key that does not start with `x-`, or that carries a described value as an application property.
  The broker answers 500, and the sentence says not to repeat that peek.

A classic queue has no delivery limit: measured on all three versions, it lost no message to the first cause or the last.

The most a peek shows is 32 because of the same count.
A quorum queue takes back 33 messages at once, and the management API closes its channel before it hands back the rest, so each message from the 34th on counts a failed delivery although the peek is answered.
Measured on 4.4.1, five peeks of 50 messages at a queue with a delivery limit of 2 dropped 17 of them, and five of 32 dropped none.

## Security notes

- The read client's closed frame set, the closed route table, whose one POST always puts the messages back, and the stream-only type check with the `x-stream-offset` backstop are the boundary, since no RabbitMQ permission set is one.
- Every inbound frame, header table and body is bounded before it is held, and every read ends within its deadline with its socket destroyed.
- Every management request goes to Host and the Management port under Path prefix, and every read to Host and the AMQP port; no other address a broker names is dialled.
- Every socket dials through the call's egress service (`src/egress.ts`, `src/amqp/dial.ts`), so Studio's private-address guard covers the management API and the AMQP dial alike; a call without the service dials nothing.
- The AMQP port is part of the connection's fingerprint and of the agent identity, since it can point at another server than Host and Management port.
- No error sentence quotes a broker's reply text or HTTP body; an object name in a sentence is a JSON string literal with every control and bidi character escaped, cut after 64 characters in prose (`src/errors.ts`).
