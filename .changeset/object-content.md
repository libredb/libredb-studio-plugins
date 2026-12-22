---
"@libredb/provider-sdk": minor
---

A package can hand over an object's stored bytes in ranges through the new optional call `objects.content`, for the object kinds that state the new optional member `hasContent`.
A `stat` request answers `{ size, revision, fileName, mediaType }`, and a `read` request hands back that revision and size and answers `{ bytes }`, exactly the range asked for, cut only by the object's end, at most `CONTENT_CHUNK_MAX_BYTES` (4 MiB).
`checkContentRequest` and `checkContentAnswer` hold both to their bounds, an answer too long, too short or not bytes refused as `content-answer-unreadable`, and `serve` carries the call.
The manifest validator refuses `hasContent` in a package that does not offer the call, and the call offered by an engine with no such kind.
A LibreDB Studio older than this version refuses a manifest that states either member, so the order is this SDK, then a Studio released with it, and only then a provider that states them.
A manifest that leaves both out validates and reads as before.
