---
"@libredb/provider-sdk": minor
---

A package can read a large HTTP answer as Studio asks for its rows.

- The text transport's `requestInParts` answers once the headers came and passed the checks of `request`, and `read` then answers the body from the connection a part at a time, while the server waits with the rest. `rest` reads what is left as one text up to a bound, and `close` lets go of it.
- A request may carry `signalUntilSent`, a signal that stops it only while it waits for one of the transport's sockets. A write that was not sent then never is, and one that was sent is told by its own answer.
- A request in line whose own signal also stopped the request ahead of it is not started in its place, so no connection is opened for it.
- `createTextTransport` answers a `TextTransportWithParts`; `TextTransport` is as it was.
- `jsonListReader` reads such a body where it is one JSON object with the rows in a list, or that list alone: it answers the rows as they end, and the rest of the object apart from them. A long text that is a cell of a row, or an item of a cell that is a list, is decoded from the bytes it stands in, which takes one copy of it less. A package whose server writes numbers that `JSON.parse` would round gives it a parser of its own.
- A source says with `boundApplied` as it closes (`SourceEnd`) that a bound of the package's own ended its rows, where only the end of the result tells it.
- `encodedRowBytesWithin` measures a row as `encodedRowBytes` does, and reads no more of it than a limit. Both take less time where a row's texts are plain ASCII, a third of it for long ones.
