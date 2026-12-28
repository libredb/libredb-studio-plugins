---
"@libredb/provider-solr": minor
---

A new provider for Apache Solr, as a standalone server and as a SolrCloud.
It lists collections, aliases and cores with their fields, runs searches of Solr's JSON Request API, reads a result page by page as rows are asked for, and shows facets as a table.
It adds and deletes documents after a confirmation, and refuses every write on a read-only connection before it is sent.
It has been run against Solr 9.11.0 and 10.1.0.
