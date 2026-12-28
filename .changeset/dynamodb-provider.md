---
"@libredb/provider-dynamodb": minor
---

A new provider for Amazon DynamoDB and the servers that speak its API.
It lists the tables with their keys, indexes and sampled attributes, runs JSON requests and PartiQL statements, reads a table page by page as rows are asked for, and says what a read evaluated.
A write changes one item, asks for confirmation where it can change or remove one, and is refused on a read-only connection before it is sent.
It has been run against DynamoDB Local 3.3.2 and ScyllaDB 2026.4.2 and not against AWS yet.
