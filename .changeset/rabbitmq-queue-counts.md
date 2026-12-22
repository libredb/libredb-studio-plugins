---
"@libredb/provider-rabbitmq": minor
---

A classic or quorum queue's row in the object tree shows how many messages it holds, ready and unacknowledged together.
A queue whose count the broker leaves out shows none, and a quorum queue's count can lag by a few seconds.
No request is added: the Queues folder already read the counts.
