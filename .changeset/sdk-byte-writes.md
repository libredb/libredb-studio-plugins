---
"@libredb/provider-sdk": minor
---

`createByteTransport` sends PUT and DELETE where it is built with them in the new `writeMethods` option; without the option it sends GET and HEAD alone, as before.
A PUT takes a `body` of bytes and a content type, is always sent with its length, and hands its bytes to the request signer as `bodyBytes`.
A request answered before its body was written ends with that answer and frees its socket, instead of holding the socket while the server reads no more.
`memoryByteTransport` answers writes under the same rules.
