---
"@libredb/provider-sdk": minor
---

`neverSent` in `@libredb/provider-sdk/net` says whether a request that its signal stopped never left the process, on the text and on the byte transport.
A package that has to end what a request began learns from it that there is nothing to end.
A request that is cancelled while its lookup is called is not sent.
