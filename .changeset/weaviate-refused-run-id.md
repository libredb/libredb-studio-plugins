---
"@libredb/provider-weaviate": patch
---

A console run whose run id is malformed or already in use is answered as `refused-before-send` with the outcome `not-sent`, and so is a request Studio's console refuses for its text or for the collection's configuration.
Each was answered as an ordinary query error whose `outcome` read `unknown`, which tells an API client that the request may have run.
A search the server serves neither over REST nor over GraphQL stays a query error, because it was sent.
