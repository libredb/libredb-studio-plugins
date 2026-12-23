---
"@libredb/provider-sdk": minor
---

A package can put a file under an object's name through the new optional call `objects.upload`, for the object kinds that state the new optional member `takesUpload`, `{ maxBytes }`.
A `look` request answers what is there, with a sentence on what becomes of it, or why the object takes no file.
A file of at most `UPLOAD_PART_BYTES` (8 MiB) goes in one `whole` request; a larger one goes through `begin`, one `part` request for each 8 MiB, and `finish`, or `abort`.
Each `part` request carries the file's `size`, so a part of any other length than `uploadPartBytes` answers for its number is refused.
A write carries what the look answered, and answers `{ changed: true }` where the target is no longer that.
A `whole` or a `finish` whose outcome is not known answers `{ unconfirmed }`, a sentence, and a raised error says that the write was not carried out.
A kind whose `maxBytes` fits one part is sent `look` and `whole` alone.
`checkUploadRequest` and `checkUploadAnswer` hold requests and answers to their bounds, refused as `request-upload-not-stated`, `request-upload-parts-not-stated`, `request-upload-value-refused`, `upload-answer-unreadable`, `upload-write-answer-unreadable` and `upload-begin-answer-unreadable`, and `serve` carries the call.
`safeguards.writePaths.objectUpload` is a fifth write path, left out where the package has no code that sends an upload, and `policy.writeReach` sums it in.
The manifest validator refuses `takesUpload` in a package that does not offer the call, the call offered by an engine with no such kind, and an engine of a package that offers it whose write path is left out.
A LibreDB Studio without this version refuses a manifest that states any of these members, so the order is this SDK, then a Studio released with it, and only then a provider that states them.
A manifest that leaves them out validates and reads as before.
`createByteTransport` and `memoryByteTransport` also send POST where they are built with it in `writeMethods`, with a body and under the same rules as PUT.
The `contentType` of a request's `body` is optional: where it is left out no Content-Type is sent or signed.
