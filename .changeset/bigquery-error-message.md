---
"@libredb/provider-bigquery": patch
---

An error message of BigQuery that holds the connection's credential is withheld, and at most 2,000 characters of one are shown.
A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place.
A service account's private key is found with or without the line feed at its end.
