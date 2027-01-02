---
"@libredb/provider-fhir": minor
---

Add a provider for servers that speak HL7 FHIR.
A search in the standard's own form is checked by the server's description before it is sent and read page by page, and a single record, its history and each of its versions can be read.
The tree lists the kinds of record with their filters, and no record is asked for before a person asks for one.
It sends reads alone, and signs in with a user and a password, a token, or OAuth2 client credentials.
