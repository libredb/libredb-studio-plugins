---
"@libredb/provider-rabbitmq": minor
---

The console can show the first messages of a classic or quorum queue, up to 32, and leave them in it: `{"vhost": "/", "queue": "orders.dlq", "peek": true, "limit": 10}`.
It is off until a connection's new Broker operations field is set to "Peek at queue messages", and a read-only connection, agent mode and MCP always refuse it.
The broker hands the messages out, marks them redelivered and puts them back; a consumer working meanwhile can get later ones first.
Studio asks before it runs one.
A quorum queue is peeked at only on a cluster whose every node runs RabbitMQ 4.4 or later, since on an older one repeated peeks can make it drop messages.
A text that is not one valid request, such as two requests with a semicolon between, is now refused before Studio opens the connection.
