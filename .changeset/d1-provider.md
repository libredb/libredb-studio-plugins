---
"@libredb/provider-d1": minor
---

The new Cloudflare D1 provider runs SQL against a D1 database through Cloudflare's D1 REST API, authenticated with an API token.
It answers open, close, health and console execute; the object tree, monitoring, maintenance and agent reads are not offered yet.
D1's API rounds an integer past 2^53, so an answer that holds one carries a warning.
