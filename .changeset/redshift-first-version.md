---
"@libredb/provider-redshift": minor
---

A new provider for Amazon Redshift, provisioned clusters and Redshift Serverless, over the server's wire protocol.
It signs in with a database user and a password, runs statements with paged results, cancels them, and shows a statement's plan without running it.
It lists the databases and their schemas with tables, external tables, views, functions and procedures, and shows the running statements, the slow ones, the sessions and the sizes of tables.
A read-only connection sends only what it can tell is a read, and lets a statement call only what has the name of one of Redshift's own reading functions.
It has been run against PostgreSQL's wire protocol and against a server of its tests, and not yet against Amazon Redshift.
