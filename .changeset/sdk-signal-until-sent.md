---
"@libredb/provider-sdk": minor
---

`signalUntilSent` of the text transport stops a request until it can be written: through its wait for a socket, its lookup, its connect and its TLS handshake.
From then on it stops nothing.
A failure it causes is one that `neverSent` is true of.
