# @libredb/provider-rabbitmq

## 0.3.18

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.3.17

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.3.16

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.3.15

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.3.14

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.3.13

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.3.12

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.3.11

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.3.10

### Patch Changes

- 37f509e: A source document is shown without indentation where indenting it would take more than 1,000,000 characters.
- e428a40: The JSON of a source document is written by the SDK's `indentedJson`, and its text is unchanged.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.3.9

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.3.8

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.3.7

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.3.6

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.3.5

### Patch Changes

- 97d0ff0: On a connection whose Broker operations does not allow a peek, or that is read-only, a peek is refused at once, in place of a question about a peek that cannot run.
  It takes a LibreDB Studio that tells the package the connection; an older one still asks first, and the peek is refused when it runs, as before.
- 4fddd52: A request this package refuses before it is sent is answered as `refused-before-send` with the outcome `not-sent`, where it was a query error with the outcome `unknown`.
  An API client sees this for a peek at an exchange or at a queue Studio does not peek at, for a stream read that names an exchange or a queue that is no stream, and for a stream read on a connection with no AMQP port.
  For the missing AMQP port the error's `code` also changes, from `CONFIG_ERROR` to `QUERY_ERROR`.
  A malformed request is `not-sent` from this package too, but Studio already refuses it before it reaches the package, so an API client sees no change there.
  In agent mode the run's record says that such a read was not sent, and a read on a connection with no AMQP port is recorded with its sentence, where it ended the run with an internal error.
  Over MCP the answer says that the statement was refused before it reached the database, and the audit reason is `mcp_statement_refused`, where it was `mcp_execution_failed`.
  A console read or peek that names an exchange now says so, where it said that the virtual host has no exchange of that name.
  For a name no queue has, the console therefore asks the broker one more question, and a failure of that question is the answer, as it already is in agent mode.
  A read or a peek that was sent keeps the kind of error it had.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.3.4

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.3.3

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.3.2

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.3.1

### Patch Changes

- 385f025: A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is an empty request.
  Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the request may have run.
- 70f11a0: After the server refuses a request that carried a body, the next request goes out on a new connection.
  It could wait for its time limit on the old one, where the server had left the refused body unread and the connection open.
- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.3.0

### Minor Changes

- 4cad3a7: The Monitoring page says what the broker is doing.
  Its overview shows the messages ready and unacknowledged, the publish, deliver and acknowledge rates, the queues and the alarm state, and to a user with the monitoring or the administrator tag also the connections, the nodes that run and the ones nearest to their memory and disk limits.
  Sessions lists the client connections, and Tables the 100 queues and streams with the most messages ready that the user can list.
  A figure the broker did not send is left out, and a broker with its statistics off says so.
  A host whose SDK is 0.7.0 or older refuses the whole overview, whose `metrics` it does not know, so a host takes this release with SDK 0.8.0 beside it.

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.0

### Minor Changes

- 9e06314: RabbitMQ 4.4 is tested, at 4.4.1, and the manifest lists it.
  On 4.4 a stream read goes on past most of the messages that end it with 541 on 4.2 and 4.3, such as one with an AMQP 1.0 application property of type uuid.
  On 4.4 a queue, stream or exchange that is gone is no longer reported as a virtual host this user has no permissions on: the broker gives both one answer.
  Where one object is read, the sentence for that answer now names each cause, on every version: the virtual host does not exist, the user has no permissions on it, or it has no object of the name.
- 2c7cc47: A peeked message says why it was dead-lettered, in four columns before its headers: `death_reason`, `death_queue`, `death_count` and `first_died_at`.
  They are read from the last death in its `x-death` header, and are empty for a message that was never dead-lettered.
  The warning for a payload nested too deep to show as text now counts cells, since a peeked message's words can be one too.
- 1bfa1bc: The console can show the first messages of a classic or quorum queue, up to 32, and leave them in it: `{"vhost": "/", "queue": "orders.dlq", "peek": true, "limit": 10}`.
  It is off until a connection's new Broker operations field is set to "Peek at queue messages", and a read-only connection, agent mode and MCP always refuse it.
  The broker hands the messages out, marks them redelivered and puts them back; a consumer working meanwhile can get later ones first.
  Studio asks before it runs one.
  A quorum queue is peeked at only on a cluster whose every node runs RabbitMQ 4.4 or later, since on an older one repeated peeks can make it drop messages.
  A text that is not one valid request, such as two requests with a semicolon between, is now refused before Studio opens the connection.
- 12d9a5e: A classic or quorum queue's row in the object tree shows how many messages it holds, ready and unacknowledged together.
  A queue whose count the broker leaves out shows none, and a quorum queue's count can lag by a few seconds.
  No request is added: the Queues folder already read the counts.
- dec85da: A queue's and a stream's Source opens with a Summary: ready and unacknowledged messages, consumers, the publish, deliver and acknowledge rates, consumer capacity, memory and message bytes.
  It replaces the Counts part.
  The Consumers part names each consumer's user, connection, peer address and channel, so a consumer that holds messages without acknowledging them can be found.
  RabbitMQ 4.2 and 4.3 do not say who an AMQP 1.0 consumer is, so its row has none of these.
  A figure the broker did not send is listed under `not_published` instead of reading as null, and a broker with its statistics off no longer reads as a queue with no consumers.
  A queue now opens on a broker whose consumer timeout is switched off, or that publishes totals in place of statistics.
- dd945f6: The console reads seven more listings of the broker: `exchanges`, `bindings`, `policies`, `consumers`, `connections`, `channels` and `nodes`, as in `{"read": "consumers", "name": "orders"}`.
  Each lists one virtual host or every one the user can list, found by a part of a name; `nodes` shows memory, disk, alarms, file descriptors and partitions.
  A user with neither the `monitoring` nor the `administrator` tag sees its own consumers, connections and channels alone, and a warning says so.
  A listing from a broker with its statistics off says that it is no proof when it is empty, and that its figures are missing when it is not.
  A text that would read as JSON nested deeper than 64 levels, which a client can choose, is shown as base64, and a warning counts such cells.
- 76f15ce: The console lists queues and streams with their figures: `{"read": "queues", "sort": "messages_ready"}`.
  It reads one virtual host or every one the user can list, by name or fullest first, and finds a queue by a part of its name, past the 500 names a folder shows.
  Each row holds the type and state, ready and unacknowledged messages, consumers, consumer capacity, message bytes and the publish, deliver and acknowledge rates.
  A request without `read` is the stream read it was, and agent mode and MCP refuse the new one.

### Patch Changes

- 4941c33: A name longer than 255 bytes, such as the queue of an MQTT client with a long client id, no longer refuses the whole folder of the object tree, or the whole console listing, it is in.
  A queue's or an exchange's detail opens with a routing key, a policy name or a binding of that length, and with a policy whose priority has a fraction.
  A quorum queue whose delivery limit is switched off shows its detail, with a `delivery_limit` of `"unlimited"`.
- 1b63e03: A `read` of one virtual host that the broker refuses says that it may not exist, or that this user may have no permissions on it.
- cc12465: Test Connection says once, for the whole connection, how many classic or quorum queues the user can read and in how many virtual hosts.
  It wrote a sentence for each of up to three virtual hosts before, with up to five queue names in each.
  When a bound of the check left a queue unchecked, the count reads "at least" and the caution says so.
- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.5

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.4

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.3

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.2

### Patch Changes

- 7657666: `providers/rabbitmq/docs/rabbitmq.md` is rewritten from the package's code and now covers its connection fields, what it supports, what it refuses, how it was measured against a live server and its security notes.
  The package is type-checked with TypeScript 7, a change to its development dependencies only.
  The bundle carries the code of `@libredb/provider-sdk` 0.4.0.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
