---
"@libredb/provider-saphana": minor
---

A new provider for SAP HANA.
It runs statements with parameters and transactions that DDL is a part of, reads a result with its large objects as rows are asked for, and shows a statement's estimated plan.
It lists the schemas with their tables, views, procedures, functions, sequences, synonyms and triggers, each with its definition, and the server's sessions, slow statements and tables.
A read-only connection sends only what it can tell is a query, and the server's own read-only setting stands behind it.
It has been run against SAP HANA 2.0, express edition, and not against SAP HANA Cloud.
