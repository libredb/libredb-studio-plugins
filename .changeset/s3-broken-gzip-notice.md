---
"@libredb/provider-s3": patch
---

The preview of a gzip-compressed JSON object whose gzip data is damaged or breaks off now says so, where it said that the document is larger than a preview reads.
A CSV, TSV or NDJSON object stored so no longer says that its last record or line was cut by the size of the read.
Broken gzip data that leaves nothing decoded to show is told as broken, where the preview said that it is not gzip data or holds only blank characters.
A CSV, TSV or NDJSON preview without one whole record or line no longer says that the text it shows is not shown.
A gzip-compressed text of exactly 1,000,000 decoded bytes, or one followed by padding that reaches past the read, is previewed as the whole text it is.
