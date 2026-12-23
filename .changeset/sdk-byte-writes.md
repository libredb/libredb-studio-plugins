---
"@libredb/provider-sdk": minor
---

`createByteTransport` sends PUT and DELETE where it is built with them in the new `writeMethods` option; without the option it sends GET and HEAD alone, as before.
A PUT takes a `body` of bytes and a content type, is always sent with its length, and hands its bytes to the request signer as `bodyBytes`.
On the byte transport a request whose answer is read before its body was written ends with that answer and frees its socket, instead of holding the socket while the server reads no more.
`memoryByteTransport` answers writes under the same rules.
A request's own header may hold 8192 bytes instead of 1024, on the text and the byte transport, since one can name an object by its percent-encoded key.
