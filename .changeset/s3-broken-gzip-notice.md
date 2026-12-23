---
"@libredb/provider-s3": patch
---

The preview of a gzip-compressed JSON object whose gzip data is damaged or breaks off now says so, where it said that the document is larger than a preview reads.
A CSV, TSV or NDJSON object stored so no longer says that its last record or line was cut by the size of the read.
A gzip-compressed text followed by padding that reaches past the read is previewed as the whole text it is.
