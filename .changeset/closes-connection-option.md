---
"@libredb/provider-sdk": minor
---

A request of the text and byte transports of `@libredb/provider-sdk/net` takes `closesConnection: true`, which closes its connection once it is answered, so the next request opens a new one.
It is for a request whose server is known to write bytes past the end of its answer, which the next request on the same connection could read as its own answer.
Without it a request leaves its connection open for the next one, as before.
