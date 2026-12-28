---
"@libredb/provider-chromadb": minor
---

A new provider for Chroma.
It lists the databases of a tenant with their collections, configurations and sampled metadata keys, and runs one JSON request at a time: records by id or filter, a search by embeddings, or a count.
Records are added, and updated, upserted or deleted after a confirmation; a delete that names no condition is refused, and a read-only connection refuses every write before it is sent.
A read goes on at its place while other clients delete and add records, and a query of a collection that never had a record has no rows.
It has been run against Chroma 1.0.0 and 1.5.9.
