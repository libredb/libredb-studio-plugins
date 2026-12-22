---
"@libredb/provider-rabbitmq": minor
---

RabbitMQ 4.4 is tested, at 4.4.1, and the manifest lists it.
On 4.4 a stream read goes on past a message that ends it with 541 on 4.2 and 4.3.
On 4.4 a queue, stream or exchange that is gone is no longer reported as a virtual host this user has no permissions on: the broker answers both the same way, and the sentence now says it can be either.
