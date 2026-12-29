---
"@libredb/provider-sdk": minor
---

A transport of `@libredb/provider-sdk/net` can state the `authority` of its server, the host and port the server knows itself by.
Every request's Host is then written from it, for a server behind a tunnel that answers only to its own name.
The socket, its lookup, the TLS identity and the server name of the handshake stay the connection's, and a signer signs the Host that is sent.
Without it nothing changes.
