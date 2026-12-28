---
"@libredb/provider-sdk": minor
---

A package can read a large HTTP answer as Studio asks for its rows.

- The text transport's `requestInParts` answers once the headers came and passed the checks of `request`, and `read` then answers the body from the connection a part at a time, while the server waits with the rest. `rest` reads what is left as one text up to a bound, and `close` lets go of it.
- `createTextTransport` answers a `TextTransportWithParts`; `TextTransport` is as it was.
- `jsonListReader` reads such a body where it is one JSON object with the rows in a list: it answers the rows as they end, and the rest of the object apart from them. A long text in a row of many megabytes is decoded from the bytes it stands in, so it takes no more than two copies while it is read. A package whose server writes numbers that `JSON.parse` would round gives it a parser of its own.
- A source says with `boundApplied` as it closes (`SourceEnd`) that a bound of the package's own ended its rows, where only the end of the result tells it.
