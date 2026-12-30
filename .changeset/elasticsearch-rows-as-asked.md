---
"@libredb/provider-elasticsearch": patch
---

The rows of an editor's statement are read from Elasticsearch and OpenSearch as Studio asks for them, a part of a page at a time, where every page was read before the first row was shown.
Several people's large results no longer stand in memory together, and a result is no longer refused for more than 256 MiB in one page.

One row of more than 32 MiB is refused with what to ask for instead.
Elasticsearch keeps a statement's cursor for a minute between two pages, and not for 45 seconds.
