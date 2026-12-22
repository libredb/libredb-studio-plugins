---
"@libredb/provider-sdk": minor
---

A package can hand over an object's stored bytes in ranges through the new optional call `objects.content`, for the object kinds that state the new optional member `hasContent`.
A `stat` request answers `{ size, revision, fileName, mediaType }`, or `{ unavailable }`, a sentence, for an object whose bytes the package does not hand over.
A `read` request hands back that revision and size and answers `{ bytes }`, exactly the range asked for, cut only by the object's end, at most `CONTENT_CHUNK_MAX_BYTES` (4 MiB), or `{ changed: true }` where that revision can no longer be read.
A `stat` may name an older `version` only for a kind that states the new optional member `hasContentVersions` beside `hasContent`; `checkContentRequest` refuses one for any other kind as `request-content-version-not-stated`.
`checkContentRequest` and `checkContentAnswer` hold requests and answers to their bounds, an answer too long, too short, not bytes or of two forms at once refused as `content-answer-unreadable`, and `serve` carries the call.
The manifest validator refuses `hasContent` in a package that does not offer the call, the call offered by an engine with no such kind, and `hasContentVersions` without `hasContent`.
A LibreDB Studio without this version refuses a manifest that states any of these members, so the order is this SDK, then a Studio released with it, and only then a provider that states them.
A manifest that leaves them out validates and reads as before.
