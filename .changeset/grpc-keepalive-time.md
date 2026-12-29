---
"@libredb/provider-sdk": minor
---

`openGrpcChannel` takes an optional `keepaliveTimeMs`, the pause between two HTTP/2 pings while a call is open, from 10,000 to 600,000.
A package states it where its server ends a call that was silent for long because of the pings.
Left out, it stays 10,000, so a package that does not state it behaves as before.

A unary call of the gRPC channel takes an optional second signal, `signalUntilSent`, as a request of the text transport does.
It stops the call only until it can be sent, and the failure is then the package's `unsent` error; from then on it does nothing.
A package states it for a call whose answer it must wait for once it was sent, such as a commit.

A request of the byte transport takes `signalUntilSent` too, with the same meaning as on the text transport: it stops the request while it waits for a socket, its lookup, its connect or its TLS handshake, and does nothing once the request can be written.
The memory byte transport of `@libredb/provider-sdk/testing` takes it as well, until its answerer is called.
