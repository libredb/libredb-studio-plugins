---
"@libredb/provider-s3": minor
---

A bucket's Source shows its unfinished uploads, the oldest first, with their upload id, start time and age: an upload that was started and never finished takes space and appears in no object listing.
`aws s3api list-multipart-uploads` and `list-parts` list them, and the parts of one with their sizes, in the console.
Agent mode reads neither.
