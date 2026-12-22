---
"@libredb/provider-rabbitmq": minor
---

RabbitMQ 4.4 is tested, at 4.4.1, and the manifest lists it.
On 4.4 a stream read goes on past most of the messages that end it with 541 on 4.2 and 4.3, such as one with an AMQP 1.0 application property of type uuid.
On 4.4 a queue, stream or exchange that is gone is no longer reported as a virtual host this user has no permissions on: the broker gives both one answer.
Where one object is read, the sentence for that answer now names each cause, on every version: the virtual host does not exist, the user has no permissions on it, or it has no object of the name.
