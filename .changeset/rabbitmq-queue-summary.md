---
"@libredb/provider-rabbitmq": minor
---

A queue's and a stream's Source opens with a Summary: ready and unacknowledged messages, consumers, the publish, deliver and acknowledge rates, consumer capacity, memory and message bytes.
It replaces the Counts part.
The Consumers part names each consumer's user, connection, peer address and channel, so a consumer that holds messages without acknowledging them can be found.
RabbitMQ 4.2 and 4.3 do not say who an AMQP 1.0 consumer is, so its row has none of these.
A figure the broker did not send is listed under `not_published` instead of reading as null, and a broker with its statistics off no longer reads as a queue with no consumers.
A queue now opens on a broker whose consumer timeout is switched off, or that publishes totals in place of statistics.
